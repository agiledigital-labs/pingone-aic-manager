#!/usr/bin/env bash
# experiment-journey-outcome-response.sh [session|outcome|response|failure|redirect|mustrun|nested|resume|gaps|upgrade|edges|alone|again|audit ...]
#
# Questions, for a next-gen scripted decision node:
#   outcome   does the script's global `outcome` route the node, which values count, and what wins
#             when `action.goTo` is called as well?
#   response  where do `withHeader`, `withStage` and `withDescription` appear, and for how long?
#   failure   what does a failed journey answer when a failure URL is set, by SetFailureUrlNode or by
#             a script writing shared state?
#   redirect  what does a RedirectCallback look like on the wire, and how is it answered?
#   mustrun   what does the tree's `mustRun` change, with and without a session?
#   nested    do the outcome and session rules hold for a script in a Page or an inner tree?
#   resume    what of the first pass (error message, session cookie, state) reaches the next?
#   gaps      ForceAuth and the journey's own session arriving at different times, replay after the
#             empty-token answer, a cleared failure URL as a later script sees it, and odd redirect
#             and header arguments
#   upgrade   what finishing a journey under an existing session does to both sessions
#   edges     whose session it is when `username` and `_id` are absent or disagree, sessions of three
#             journeys, odd ForceAuth values, an inner tree under its own session, an authId alone at
#             other callbacks, and an authId replayed after its session was minted
#   alone     an authId without callbacks after every list of one or two callbacks (three at the root)
#   again     an authId without callbacks at a Page of collectors, before and after a rejected
#             answer, and after a script that set an error message
#   audit     whom the am-authentication tree record of a success names (reads the tenant's logs)
#
# Method: throwaway trees whose outcomes `true` / `false` / `other` each lead to their own scripted
# node that names itself in a HiddenValueCallback, so the route taken is read from the response and
# cannot be confused with a failed journey. Each group has a `goTo` control.
# Objects are zzr6-*, deleted on exit, deletion confirmed by a GET.

set -uo pipefail
export EXPERIMENT_PREFIX="${EXPERIMENT_PREFIX:-zzr6}"
# shellcheck disable=SC1091  # the prelude is checked on its own
. "$(dirname "${BASH_SOURCE[0]}")/experiment-journey-prelude.sh"

GROUPS_WANTED="${*:-session outcome response failure redirect mustrun nested resume gaps upgrade edges alone again audit renamed}"
export GROUPS_WANTED
python3 - <<'PY' 2>&1 | "$REDACT" --redact
import json, os, re, subprocess, time, urllib.error, urllib.parse, urllib.request
from concurrent.futures import ThreadPoolExecutor
from experiment_journey_lib import (AUTHN, BASE, FAILURE, NODES, REALM, SUCCESS, TREES, RP, Fixture,
                                    authenticate as authenticate_once, call, cbs, hidden, list_outcomes, log, safe, token)

want = os.environ["GROUPS_WANTED"].split()
fx = Fixture("or")
SD = "ScriptedDecisionNode"
token()  # one mint before the threads start
MARKS = {}


def authenticate(tree, *a, **k):
    """A tree just written can answer "No Configuration found" until it propagates."""
    for wait in (1, 3, 6, 0):
        r = authenticate_once(tree, *a, **k)
        if not (r[0] == 400 and "No Configuration" in json.dumps(r[1])):
            break
        time.sleep(wait)
    return r


def brief(resp):
    st, b, _ = resp
    if isinstance(b, dict) and "callbacks" in b:
        rest = {k: v for k, v in safe(b).items() if k not in ("callbacks", "authId")}
        return f"HTTP {st} {json.dumps(cbs(b))} rest={json.dumps(rest)}"
    return f"HTTP {st} {json.dumps(safe(b))}"


def mark(tag, name):
    """A node naming itself: reached means the route was taken. One script per name, many nodes."""
    return fx.node(SD, {"script": MARKS[name], "outcomes": ["true"], "outputs": ["*"], "inputs": ["*"]})


def routed(tag, src, extra_nodes=None):
    """One script whose three outcomes each reach their own marker."""
    ms = {o: mark(tag, o) for o in ("true", "false", "other")}
    s = fx.scripted(tag, src, ["true", "false", "other"])
    nodes = {s: (SD, "s", dict(ms))}
    nodes.update({m: (SD, o, {"true": SUCCESS}) for o, m in ms.items()})
    return fx.tree(tag, s, nodes)


ONLY = os.environ.get("CASES")  # a regular expression over case names, to re-run a few


def run(cases, work):
    cases = {k: v for k, v in cases.items() if not ONLY or re.search(ONLY, k)}
    with ThreadPoolExecutor(3) as ex:
        for name, out in zip(cases, ex.map(lambda k: guarded(work, k, cases[k]), cases)):
            log(f"[{name}] {out}")


def guarded(work, k, v):
    try:
        return work(k, v)
    except Exception as e:  # one refused case must not hide the others
        return f"PROBE ERROR {e}"


def outcome():
    log("=== outcome")
    cases = {
        "control-goto": 'action.goTo("false");',
        "assign-true": 'outcome = "true";',
        "assign-false": 'outcome = "false";',
        "var": 'var outcome = "false";',
        "let": 'let outcome = "false";',
        "const": 'const outcome = "false";',
        "in-iife": '(function () { outcome = "false"; })();',
        "this-outcome": 'this.outcome = "false";',
        "concat": 'var f = "fal"; outcome = f + "se";',
        "boolean": "outcome = false;",
        "boolean-true": "outcome = true;",
        "string-object": 'outcome = new String("false");',
        "java-string": 'outcome = requestHeaders.get("x-zz-route").get(0);',
        "number": "outcome = 5;",
        "empty": 'outcome = "";',
        "undeclared": 'outcome = "nope";',
        "null": "outcome = null;",
        "nothing": "var x = 1;",
        "completion": '"false";',
        "goto-then-assign": 'action.goTo("false"); outcome = "other";',
        "assign-then-goto": 'outcome = "other"; action.goTo("false");',
        "goto-then-null": 'action.goTo("false"); outcome = null;',
        "goto-undeclared-assign-ok": 'action.goTo("nope"); outcome = "other";',
        "builder-no-goto": 'action.withErrorMessage("x"); outcome = "false";',
        "builder-session": 'action.putSessionProperty("zza", "1"); outcome = "false";',
        "callback-and-assign": 'if (callbacks.isEmpty()) { callbacksBuilder.textOutputCallback(0, "first"); outcome = "false"; } else { outcome = "other"; }',
        "assign-then-throw": 'outcome = "false"; throw new Error("zz");',
        "read-before": 'nodeState.putShared("zzt", typeof outcome); outcome = String(typeof outcome) === "undefined" ? "false" : "other";',
        "read-after-goto": 'action.goTo("true"); if (typeof outcome === "undefined") { action.goTo("false"); } else { action.goTo("other"); }',
    }

    def work(k, src):
        tree = routed("o-" + k, src)
        r = authenticate(tree, headers={"X-Zz-Route": "false"})
        out = f"{r[0]} route={hidden(r[1], 'route')}" if hidden(r[1], "route") else brief(r)
        if k == "callback-and-assign" and r[0] == 200:
            r2 = authenticate(tree, r[1])
            out += f"  | answered: route={hidden(r2[1], 'route')} {brief(r2) if r2[0] != 200 else ''}"
        return out

    run(cases, work)
    # The message a builder set, when the global routes to the failure node.
    def fail(k, src):
        s = fx.scripted("of-" + k, src, ["true", "false"])
        return brief(authenticate(fx.tree("of-" + k, s, {s: (SD, "s", {"true": SUCCESS, "false": FAILURE})})))
    run({"message-assign": 'action.withErrorMessage("zz message"); outcome = "false";',
         "message-separate-goto": 'action.withErrorMessage("zz message"); action.goTo("false");',
         "message-only": 'action.withErrorMessage("zz message");'}, fail)


def response():
    log("=== response")
    cb = 'callbacksBuilder.textOutputCallback(0, "t");'
    first = "if (callbacks.isEmpty()) { %s } else { %s }"
    cases = {
        "control": cb,
        "all": cb + 'action.withHeader("zz header").withStage("zz stage").withDescription("zz description");',
        "before-callback": 'action.withHeader("zz header").withStage("zz stage").withDescription("zz description");' + cb,
        "header": cb + 'action.withHeader("zz header");',
        "stage": cb + 'action.withStage("zz stage");',
        "description": cb + 'action.withDescription("zz description");',
        "with-goto": cb + 'action.withHeader("zz header").withStage("zz stage").withDescription("zz description").goTo("true");',
        "twice": cb + 'action.withHeader("one"); action.withHeader("two");',
        "empty": cb + 'action.withHeader("").withStage("").withDescription("");',
        "null": cb + 'action.withHeader(null).withStage(null).withDescription(null);',
        "number": cb + "action.withHeader(5).withStage(true);",
        "json-stage": cb + 'action.withStage(JSON.stringify({a: "b"}));',
        "error-message": cb + 'action.withErrorMessage("zz error").withHeader("zz header");',
        "second-pass": first % (cb + 'action.withHeader("pass one").withStage("s1");', cb),
        "no-callback-false": 'action.withHeader("zz header").withStage("zz stage").withDescription("zz description").goTo("false");',
        "no-callback-true": 'action.withHeader("zz header").withStage("zz stage").withDescription("zz description").goTo("true");',
        "no-goto-no-callback": 'action.withHeader("zz header").withStage("zz stage");',
    }

    def work(k, src):
        nxt = mark("r-" + k, "next")
        s = fx.scripted("r-" + k, src, ["true", "false"])
        t = fx.tree("r-" + k, s, {s: (SD, "s", {"true": nxt, "false": FAILURE}), nxt: (SD, "n", {"true": SUCCESS})})
        r = authenticate(t)
        out = brief(r)
        if k == "second-pass":
            out += "\n    answered: " + brief(authenticate(t, r[1]))
        return out

    run(cases, work)

    # The same three from a script inside a Page, whose own header/description/stage compete.
    def page(k, cfg):
        body, script = cfg
        s = fx.scripted("p-" + k, script, ["true"])
        uc = fx.node("UsernameCollectorNode", {})
        p = fx.node("PageNode", {**body, "nodes": [
            {"_id": uc, "nodeType": "UsernameCollectorNode", "displayName": "u"},
            {"_id": s, "nodeType": SD, "displayName": "s"}]})
        t = fx.tree("p-" + k, p, {p: ("PageNode", "p", {"true": SUCCESS})})
        return brief(authenticate(t))

    full = 'if (callbacks.isEmpty()) { ' + cb + 'action.withHeader("script header").withStage("script stage").withDescription("script description"); } else { action.goTo("true"); }'
    run({"page-bare": ({"pageHeader": {}, "pageDescription": {}}, full),
         "page-own": ({"pageHeader": {"en": "page header"}, "pageDescription": {"en": "page description"}, "stage": "page stage"}, full),
         "page-own-control": ({"pageHeader": {"en": "page header"}, "pageDescription": {"en": "page description"}, "stage": "page stage"}, 'if (callbacks.isEmpty()) { ' + cb + ' } else { action.goTo("true"); }')}, page)


def failure():
    log("=== failure")
    st, schema, _ = call("POST", f"{NODES}/SetFailureUrlNode?_action=schema", {})
    log("schema SetFailureUrlNode", st, json.dumps(schema)[:900])
    st, tpl, _ = call("POST", f"{NODES}/SetFailureUrlNode?_action=template", {})
    log("template", st, json.dumps(tpl), "outcomes", list_outcomes("SetFailureUrlNode", {}))
    U, V = "https://app.example.com/failed?code=1", "/enduser/failed"
    F = {"false": FAILURE, "true": SUCCESS}
    fails = 'action.goTo("false");'

    def tree_with(k, node_cfg, src):
        s = fx.scripted("f-" + k, src, ["true", "false"])
        if node_cfg is None:
            return fx.tree("f-" + k, s, {s: (SD, "s", F)})
        n = fx.node("SetFailureUrlNode", node_cfg)
        return fx.tree("f-" + k, n, {n: ("SetFailureUrlNode", "url", {"outcome": s}), s: (SD, "s", F)})

    dump = ('var o = {}; var it = nodeState.keys().iterator(); while (it.hasNext()) { var k = String(it.next());'
            ' o[k] = k === "failureUrl" || k === "successUrl" ? String(nodeState.get(k)) : "-"; }'
            'callbacksBuilder.hiddenValueCallback("state", JSON.stringify(o));')
    cases = {
        "control": (None, fails),
        "node-absolute": ({"failureUrl": U}, fails),
        "node-relative": ({"failureUrl": V}, fails),
        "node-message": ({"failureUrl": U}, 'action.goTo("false").withErrorMessage("zz message");'),
        "node-throw": ({"failureUrl": U}, 'throw new Error("zz");'),
        "node-undeclared": ({"failureUrl": U}, 'action.goTo("nope");'),
        "node-dump": ({"failureUrl": U}, dump),
        "node-success": ({"failureUrl": U}, 'nodeState.putShared("username", "zz-nobody"); action.goTo("true");'),
        "node-none": ({}, fails),
        "node-empty": ({"failureUrl": ""}, fails),
        "node-then-script": ({"failureUrl": U}, f'nodeState.putShared("failureUrl", "{V}"); ' + fails),
        "script-shared": (None, f'nodeState.putShared("failureUrl", "{U}"); ' + fails),
        "script-transient": (None, f'nodeState.putTransient("failureUrl", "{U}"); ' + fails),
        "script-number": (None, 'nodeState.putShared("failureUrl", 5); ' + fails),
        "script-null": (None, 'nodeState.putShared("failureUrl", null); ' + fails),
        "script-stage-header": (None, f'nodeState.putShared("failureUrl", "{U}"); action.withHeader("h").withStage("s").goTo("false");'),
    }

    def work(k, cfg):
        return brief(authenticate(tree_with(k, *cfg)))
    run(cases, work)
    t = tree_with("goto", {"failureUrl": U}, fails)
    log("[node + gotoOnFail param]", brief(authenticate(t, params={"gotoOnFail": "https://other.example.com/x"})))
    t = tree_with("goto2", None, fails)
    log("[gotoOnFail param only]", brief(authenticate(t, params={"gotoOnFail": "https://other.example.com/x"})))

    # Set inside an inner tree; the outer tree fails.
    n = fx.node("SetFailureUrlNode", {"failureUrl": U})
    inner = fx.tree("f-inner", n, {n: ("SetFailureUrlNode", "url", {"outcome": FAILURE})}, inner_only=True)
    ev = fx.node("InnerTreeEvaluatorNode", {"tree": inner})
    t = fx.tree("f-outer", ev, {ev: ("InnerTreeEvaluatorNode", "i", {"true": SUCCESS, "false": FAILURE})})
    log("[inner sets, outer fails]", brief(authenticate(t)))


def redirect():
    log("=== redirect")
    u = "https://idp.example.com/authorize?x=1"
    cases = {
        "get-3": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET");',
        "post-3-data": f'callbacksBuilder.redirectCallback("{u}", {{a: "1", b: "2"}}, "POST");',
        "tracking-true": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", true);',
        "status-5": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", "zzstatus", "zzback");',
        "all-6": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", "zzstatus", "zzback", true);',
        "null-data": f'callbacksBuilder.redirectCallback("{u}", null, "GET");',
        "number-data": f'callbacksBuilder.redirectCallback("{u}", {{a: 1}}, "POST");',
        "lower-method": f'callbacksBuilder.redirectCallback("{u}", {{}}, "get");',
        "with-hidden": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET"); callbacksBuilder.hiddenValueCallback("h", "v");',
    }
    after = (' else { var n = callbacks.isEmpty(); var r = "?"; try { r = String(callbacks.getRedirectCallbacks().size()); } catch (e) { r = String(e); }'
             ' nodeState.putShared("zzseen", "empty=" + n + " redirect=" + r + " code=" + (requestParameters.get("code") ? String(requestParameters.get("code").get(0)) : null)); action.goTo("true"); }')

    def work(k, src):
        d = fx.scripted("rd-" + k + "-d", 'callbacksBuilder.hiddenValueCallback("seen", String(nodeState.get("zzseen")));', ["true"])
        s = fx.scripted("rd-" + k, "if (callbacks.isEmpty()) { " + src + " }" + after, ["true"])
        t = fx.tree("rd-" + k, s, {s: (SD, "s", {"true": d}), d: (SD, "d", {"true": SUCCESS})})
        r = authenticate(t)
        out = brief(r)
        if r[0] != 200:
            return out
        raw = [sorted(c) for c in r[1].get("callbacks", [])]
        out += f"\n    raw keys {raw} set-cookie={sorted(x.split('=')[0] for x in [r[2].get('Set-Cookie') or ''] if x)}"
        out += "\n    answered with callbacks: " + brief(authenticate(t, r[1]))
        out += "\n    answered authId only + ?code: " + brief(authenticate(t, {"authId": r[1]["authId"]}, params={"code": "zz1"}))
        return out
    run(cases, work)


def mustrun():
    log("=== mustrun")
    user = fx.name("mr")
    fx.idm_user({"userName": user, "givenName": "Zz", "sn": "Mr", "mail": user + "@example.com"})

    def raw(tree, cookie=None, params=None, body=None):
        q = {"authIndexType": "service", "authIndexValue": tree, **(params or {})}
        h = {"Accept-API-Version": AUTHN, "Content-Type": "application/json"}
        if cookie:
            h["Cookie"] = cookie
        req = urllib.request.Request(f"{BASE}/am/json/realms/root/realms/{REALM}/authenticate?" + urllib.parse.urlencode(q),
                                     data=json.dumps(body or {}).encode(), method="POST", headers=h)
        try:
            with urllib.request.urlopen(req) as r:
                raw_, st, hd = r.read(), r.status, r.headers
        except urllib.error.HTTPError as e:
            raw_, st, hd = e.read(), e.code, e.headers
        try:
            b = json.loads(raw_)
        except ValueError:
            b = raw_.decode(errors="replace")
        return st, b, hd.get_all("Set-Cookie") or []

    def tree(tag, must, src=None):
        """First pass shows journey.mustRun() and existingSession; answering succeeds."""
        s = fx.scripted("m-" + tag, src or (
            'if (callbacks.isEmpty()) { callbacksBuilder.hiddenValueCallback("ran", "mustRun=" + journey.mustRun() + " session=" + (typeof existingSession !== "undefined" && existingSession !== null)); }'
            f' else {{ nodeState.putShared("username", "{user}"); outcome = "true"; }}'), ["true"])
        name = fx.tree("m-" + tag, s, {s: (SD, "s", {"true": SUCCESS})})
        if must:
            path = f"{TREES}/{urllib.parse.quote(name)}"
            _, doc, _ = call("GET", path)
            doc = {k: v for k, v in doc.items() if k != "_rev"}
            doc["mustRun"] = True
            st, b, _ = call("PUT", path, doc)
            log(f"    {tag}: mustRun set, PUT {st}, reads {b.get('mustRun') if isinstance(b, dict) else b}")
        return name

    def login(name):
        r = raw(name)
        log(f"    first call: {brief(r)}")
        if r[0] != 200 or "authId" not in r[1]:
            return None
        r2 = raw(name, body=r[1])
        log(f"    answered: {brief((r2[0], r2[1], None))}")
        for c in r2[2]:
            nm, _, rest = c.partition("=")
            v = rest.partition(";")[0]
            if len(v) > 20 and nm != "amlbcookie":
                return f"{nm}={v}"
        return None

    plain, must, plain2 = tree("plain", False), tree("must", True), tree("plain2", False)
    log("  -- plain, no session"); c1 = login(plain)
    log("  -- must, no session"); c2 = login(must)
    log("  cookies obtained:", bool(c1), bool(c2))
    for label, ck in (("session from plain", c1), ("session from must", c2)):
        if not ck:
            continue
        for nm, t in (("plain", plain), ("must", must), ("plain2", plain2)):
            log(f"[{nm} with {label}]", brief(raw(t, ck)))
            log(f"[{nm} with {label}, ForceAuth=true]", brief(raw(t, ck, {"ForceAuth": "true"})))
    # answering a must journey while the session is presented
    if c1:
        r = raw(must, c1)
        if r[0] == 200 and "authId" in r[1]:
            r2 = raw(must, c1, body=r[1])
            log("[must with session, answered]", brief((r2[0], r2[1], None)), "same token as before:",
                isinstance(r2[1], dict) and c1.endswith(str(r2[1].get("tokenId"))))
    # mustRun on an inner tree only / on the outer only, no session
    for tag, om, im in (("inner", False, True), ("outer", True, False)):
        s = fx.scripted("mi-" + tag, 'callbacksBuilder.hiddenValueCallback("ran", "inner mustRun=" + journey.mustRun());', ["true"])
        inner = fx.tree("mi-in-" + tag, s, {s: (SD, "s", {"true": SUCCESS})}, inner_only=True)
        ev = fx.node("InnerTreeEvaluatorNode", {"tree": inner})
        outer = fx.tree("mi-out-" + tag, ev, {ev: ("InnerTreeEvaluatorNode", "i", {"true": SUCCESS, "false": FAILURE})})
        for nm, on in ((outer, om), (inner, im)):
            if on:
                path = f"{TREES}/{urllib.parse.quote(nm)}"
                _, doc, _ = call("GET", path)
                doc = {k: v for k, v in doc.items() if k != "_rev"}
                doc["mustRun"] = True
                call("PUT", path, doc)
        log(f"[mustRun on {tag} only, no session]", brief(authenticate(outer)))
        if c1:
            log(f"[mustRun on {tag} only, with session]", brief(raw(outer, c1)))


def session():
    """Does putSessionProperty survive when the script routes with the global instead of goTo?"""
    log("=== session")
    reader = fx.scripted("s-reader", 'callbacksBuilder.hiddenValueCallback("s", String(existingSession ? existingSession.get("zzp") : "no session"));', ["true"])
    rt = fx.tree("s-reader", reader, {reader: (SD, "r", {"true": SUCCESS})})

    def work(k, src):
        user = fx.name("u-" + k)
        fx.idm_user({"userName": user, "givenName": "Zz", "sn": "S", "mail": user + "@example.com"})
        s = fx.scripted("s-" + k, f'nodeState.putShared("username", "{user}");' + src, ["true"])
        r = authenticate(fx.tree("s-" + k, s, {s: (SD, "s", {"true": SUCCESS})}))
        if r[0] != 200:
            return brief(r)
        cookie_name = call("GET", "/am/json/serverinfo/*", api="resource=1.1", auth=False)[1]["cookieName"]
        return brief(authenticate(rt, headers={"Cookie": f"{cookie_name}={r[1]['tokenId']}"}))
    run({"goto": 'action.goTo("true").putSessionProperty("zzp", "1");',
         "goto-separate": 'action.putSessionProperty("zzp", "1"); action.goTo("true");',
         "assign": 'action.putSessionProperty("zzp", "1"); outcome = "true";'}, work)


COOKIE = {}


def cookie_for(token_id):
    if not COOKIE:
        COOKIE["name"] = call("GET", "/am/json/serverinfo/*", api="resource=1.1", auth=False)[1]["cookieName"]
    return {"Cookie": f"{COOKIE['name']}={token_id}"}


def user(tag):
    name = fx.name("u-" + tag)
    fx.idm_user({"userName": name, "givenName": "Zz", "sn": "S", "mail": name + "@example.com"})
    return name


SHOW_SESSION = ('var o = {}; ["zza", "zzb", "Service"].forEach(function (k) { o[k] = typeof existingSession === "undefined" ? "undeclared" : existingSession === null ? "null" : String(existingSession.get(k)); });'
                'callbacksBuilder.hiddenValueCallback("s", JSON.stringify(o));')


def hide_run(text):
    return str(text).replace(fx.run, "RUN")


def nested():
    log("=== nested")
    reader = fx.scripted("n-reader", SHOW_SESSION, ["true"])
    rt = fx.tree("n-reader", reader, {reader: (SD, "r", {"true": SUCCESS})})
    who = user("nested")
    cb = 'callbacksBuilder.textOutputCallback(0, "t");'

    def page_tree(k, src):
        ms = {o: mark(k, o) for o in ("true", "false", "other")}
        s = fx.scripted("np-" + k, src, ["true", "false", "other"])
        p = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
        nodes = {p: ("PageNode", "p", dict(ms))}
        nodes.update({m: (SD, o, {"true": SUCCESS}) for o, m in ms.items()})
        return fx.tree("np-" + k, p, nodes)

    def page(k, src):
        t = page_tree(k, src)
        r = authenticate(t)
        out = brief(r)
        if r[0] == 200 and not hidden(r[1], "route"):
            out += "\n    submitted: " + brief(authenticate(t, r[1]))
        return out
    first = "if (callbacks.isEmpty()) { %s } else { %s }"
    run({"page no-callback goto": 'action.goTo("false");',
         "page no-callback assign": 'outcome = "false";',
         "page no-callback boolean": "outcome = false;",
         "page submit goto": first % (cb, 'action.goTo("false");'),
         "page submit assign": first % (cb, 'outcome = "false";'),
         "page submit goto+assign": first % (cb, 'action.goTo("true"); outcome = "false";'),
         "page submit assign+message": first % (cb, 'action.withErrorMessage("zz message"); outcome = "nope";')}, page)

    def inner_tree(k, src, outcomes=("true", "false")):
        s = fx.scripted("ni-" + k, src, list(outcomes))
        inner = fx.tree("ni-in-" + k, s, {s: (SD, "s", {"true": SUCCESS, "false": FAILURE})}, inner_only=True)
        ev = fx.node("InnerTreeEvaluatorNode", {"tree": inner})
        return ev

    def inner(k, src):
        ms = {o: mark(k, o) for o in ("true", "false")}
        ev = inner_tree(k, src)
        t = fx.tree("ni-" + k, ev, {ev: ("InnerTreeEvaluatorNode", "i", dict(ms)),
                                   **{m: (SD, o, {"true": SUCCESS}) for o, m in ms.items()}})
        return brief(authenticate(t))
    run({"inner goto": 'action.goTo("false");', "inner assign": 'outcome = "false";', "inner assign true": 'outcome = "true";',
         "inner nothing": "var x = 1;", "inner undeclared": 'outcome = "nope";', "inner throw": 'throw new Error("zz");',
         "inner boolean": "outcome = true;"}, inner)

    put = 'action.putSessionProperty("zza", "1");'
    name = f'nodeState.putShared("username", "{who}");'

    def read_back(r):
        if r[0] != 200 or not r[1].get("tokenId"):
            return brief(r)
        return hide_run(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"]))))

    def session_inner(k, src):
        ev = inner_tree(k, src)
        return read_back(authenticate(fx.tree("ns-" + k, ev, {ev: ("InnerTreeEvaluatorNode", "i", {"true": SUCCESS, "false": FAILURE})})))
    run({"inner session goto": name + put + 'action.goTo("true");',
         "inner session assign": name + put + 'outcome = "true";'}, session_inner)

    def session_page(k, src):
        s = fx.scripted("nq-" + k, src, ["true"])
        p = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
        t = fx.tree("nq-" + k, p, {p: ("PageNode", "p", {"true": SUCCESS})})
        r = authenticate(t)
        return read_back(authenticate(t, r[1]) if r[0] == 200 and "authId" in r[1] else r)
    run({"page session discovery only": first % (name + put + cb + 'action.goTo("true");', 'action.goTo("true");'),
         "page session discovery no goto": first % (name + put + cb, 'action.goTo("true");'),
         "page session submission": first % (name + cb, put + 'action.goTo("true");'),
         "page session no callback": name + put + 'action.goTo("true");'}, session_page)

    def session_plain(k, src):
        s = fx.scripted("nr-" + k, src, ["true"])
        t = fx.tree("nr-" + k, s, {s: (SD, "s", {"true": SUCCESS})})
        r = authenticate(t)
        return read_back(authenticate(t, r[1]) if r[0] == 200 and "authId" in r[1] else r)
    run({"session beside callback, goto": first % (name + put + cb + 'action.goTo("true");', 'action.goTo("true");'),
         "session beside callback, no goto": first % (name + put + cb, 'action.goTo("true");'),
         "session beside callback, assign": first % (name + put + cb + 'outcome = "true";', 'action.goTo("true");')}, session_plain)


def resume():
    log("=== resume")
    cb = 'callbacksBuilder.textOutputCallback(0, "t");'
    first = "if (callbacks.isEmpty()) { %s } else { %s }"

    def message(k, cfg):
        page, src = cfg
        s = fx.scripted("rm-" + k, src, ["true", "false"])
        ends = {"true": SUCCESS, "false": FAILURE}
        if page:
            p = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
            t = fx.tree("rm-" + k, p, {p: ("PageNode", "p", ends)})
        else:
            t = fx.tree("rm-" + k, s, {s: (SD, "s", ends)})
        return brief(authenticate(t, authenticate(t)[1]))
    msg = 'action.withErrorMessage("zz first");'
    run({"message beside callback, goto false": (False, first % (cb + msg, 'action.goTo("false");')),
         "message beside callback, assign false": (False, first % (cb + msg, 'outcome = "false";')),
         "message beside callback and goto": (False, first % (cb + msg + 'action.goTo("true");', 'action.goTo("false");')),
         "page message beside callback": (True, first % (cb + msg, 'action.goTo("false");')),
         "header null clears": (False, "if (callbacks.isEmpty()) { " + cb + " } " + cb + 'action.withHeader("one"); action.withHeader(null); action.withStage("s"); action.withStage(""); action.withDescription(1.5);')}, message)

    # Two failure URL nodes, the second with none configured.
    s = fx.scripted("ru", 'action.goTo("false");', ["true", "false"])
    n1, n2 = fx.node("SetFailureUrlNode", {"failureUrl": "/zz/first"}), fx.node("SetFailureUrlNode", {})
    t = fx.tree("ru", n1, {n1: ("SetFailureUrlNode", "a", {"outcome": n2}), n2: ("SetFailureUrlNode", "b", {"outcome": s}),
                           s: (SD, "s", {"true": SUCCESS, "false": FAILURE})})
    log("[failure url then none]", brief(authenticate(t)))

    # Redirect arguments, and what the pass after a redirect sees.
    u = "https://idp.example.com/authorize"
    seen = ('var o = {pass: callbacks.isEmpty() ? "empty" : "callbacks", shared: String(nodeState.get("zzs")), transient: String(nodeState.get("zzt"))};'
            'callbacksBuilder.hiddenValueCallback("seen", JSON.stringify(o));')
    setup = 'if (nodeState.get("zzs") === null) { nodeState.putShared("zzs", "1"); nodeState.putTransient("zzt", "1"); %s } else { ' + seen + " }"

    def red(k, src):
        s = fx.scripted("rr-" + k, src, ["true"])
        t = fx.tree("rr-" + k, s, {s: (SD, "s", {"true": SUCCESS})})
        r = authenticate(t)
        out = brief(r)
        if r[0] == 200:
            ids = [c.get("_id") for c in r[1]["callbacks"]]
            r2 = authenticate(t, {"authId": r[1]["authId"]})
            out += f" ids={ids}\n    authId only: {brief(r2)}"
            if r2[0] == 200:
                out += f" ids={[c.get('_id') for c in r2[1]['callbacks']]}"
        return out
    run({"redirect 4th string false": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", "false");',
         "redirect 4th number": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", 1);',
         "redirect 6th true": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", "a", "b", true);',
         "redirect 6th string": f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET", "a", "b", "true");',
         "redirect PUT": f'callbacksBuilder.redirectCallback("{u}", {{}}, "PUT");',
         "redirect null method": f'callbacksBuilder.redirectCallback("{u}", {{}}, null);',
         "redirect state": setup % f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET");',
         "redirect with name": setup % f'callbacksBuilder.redirectCallback("{u}", {{}}, "GET"); callbacksBuilder.nameCallback("n");',
         "control name, authId only": setup % 'callbacksBuilder.nameCallback("n");',
         "control hidden, authId only": setup % 'callbacksBuilder.hiddenValueCallback("h", "v");'}, red)

    # A session presented on one request of the journey and not the other.
    def session_of(tag):
        who = user("rs-" + tag)
        s = fx.scripted("rs-mint-" + tag, f'nodeState.putShared("username", "{who}"); action.putSessionProperty("zza", "{tag}").goTo("true");', ["true"])
        return cookie_for(authenticate(fx.tree("rs-mint-" + tag, s, {s: (SD, "s", {"true": SUCCESS})}))[1]["tokenId"])
    a, b = session_of("A"), session_of("B")
    s = fx.scripted("rs", SHOW_SESSION, ["true"])
    t = fx.tree("rs", s, {s: (SD, "s", {"true": SUCCESS})})
    for label, h1, h2 in (("A then A", a, a), ("A then none", a, None), ("A then B", a, b), ("none then A", None, a), ("none then none", None, None)):
        r = authenticate(t, headers=h1)
        r2 = authenticate(t, r[1], headers=h2)
        log(f"[session {label}]", hide_run(brief(r)), "\n    answered:", hide_run(brief(r2)))

    # The same journey's own session arriving only on the second request.
    who = user("own")
    s = fx.scripted("ro", f'if (callbacks.isEmpty()) {{ callbacksBuilder.textOutputCallback(0, typeof existingSession); }} else {{ nodeState.putShared("username", "{who}"); action.goTo("true"); }}', ["true"])
    t = fx.tree("ro", s, {s: (SD, "s", {"true": SUCCESS})})
    own = authenticate(t, authenticate(t)[1])
    mine = cookie_for(own[1]["tokenId"])
    log("[own session minted]", brief(own))
    log("[own session, fresh request]", brief(authenticate(t, headers=mine)))
    log("[own session only on the answer]", brief(authenticate(t, authenticate(t)[1], headers=mine)))
    r = authenticate(t, headers=mine, params={"ForceAuth": "true"})
    log("[own session, ForceAuth=true]", brief(r))
    log("[own session, answered without ForceAuth]", brief(authenticate(t, r[1], headers=mine)))
    r = authenticate(t, headers=mine, params={"ForceAuth": "true"})
    log("[own session, answered with ForceAuth]", brief(authenticate(t, r[1], headers=mine, params={"ForceAuth": "true"})))


def upgrade():
    log("=== upgrade")
    cb = 'callbacksBuilder.textOutputCallback(0, "t");'
    first = "if (callbacks.isEmpty()) { %s } else { %s }"
    reader = fx.scripted("ur", SHOW_SESSION, ["true"])
    rt = fx.tree("ur", reader, {reader: (SD, "s", {"true": SUCCESS})})

    # A script writing the value an incoming session already holds, and finishing as the session's own
    # user or as another one. Which sessions are left afterwards?
    alice = user("alice")
    uid = fx.created[-1][1].rsplit("/", 1)[-1]
    bob = user("bob")
    ms = fx.scripted("mint", f'nodeState.putShared("username", "{alice}"); action.putSessionProperty("zza", "1").goTo("true");', ["true"])
    mt = fx.tree("mint", ms, {ms: (SD, "s", {"true": SUCCESS})})

    def same_value(k, cfg):
        body, carry, who = cfg
        src = cookie_for(authenticate(mt)[1]["tokenId"])
        s = fx.scripted("gv-" + k, first % (body + cb, f'nodeState.putShared("username", "{who}"); action.goTo("true");'), ["true"])
        tr = fx.tree("gv-" + k, s, {s: (SD, "s", {"true": SUCCESS})})
        r = authenticate(tr, authenticate(tr, headers=src)[1], headers=src if carry else None)
        old = "\n    old session: " + hide_run(brief(authenticate(rt, headers=src)))
        if r[0] != 200 or not r[1].get("tokenId"):
            return brief(r) + old
        return hide_run(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"])))) + old
    write = 'action.putSessionProperty("zza", "%s");'
    run({"same value, answered without": (write % 1, False, alice), "same value, answered with": (write % 1, True, alice),
         "other value, answered without": (write % 2, False, alice), "other value, answered with": (write % 2, True, alice),
         "no write, answered without": ("", False, alice), "no write, answered with": ("", True, alice),
         "other user, answered without": ("", False, bob), "other user, answered with": ("", True, bob),
         "other user, own property": (write % 2, True, bob)}, same_value)

    # The same, with nothing but one request.
    def one_pass(k, who):
        src = cookie_for(authenticate(mt)[1]["tokenId"])
        s = fx.scripted("gw-" + k, f'nodeState.putShared("username", "{who}"); action.goTo("true");', ["true"])
        r = authenticate(fx.tree("gw-" + k, s, {s: (SD, "s", {"true": SUCCESS})}), headers=src)
        return brief(r) + "\n    old session: " + hide_run(brief(authenticate(rt, headers=src)))
    run({"one pass, same user": alice, "one pass, other user": bob}, one_pass)

    # A journey that fails under a session.
    src = cookie_for(authenticate(mt)[1]["tokenId"])
    s = fx.scripted("gx", 'action.goTo("false");', ["true", "false"])
    log("[failed under a session]", brief(authenticate(fx.tree("gx", s, {s: (SD, "s", {"true": SUCCESS, "false": FAILURE})}), headers=src)),
        "\n    old session:", hide_run(brief(authenticate(rt, headers=src))))

    # A session two journeys have made: which of them does it stop, and whom does it name?
    who_is = fx.scripted("gz", 'var o = {}; ["Service", "UserToken", "UserId", "Principal", "sun.am.UniversalIdentifier", "AuthLevel", "zza"].forEach(function (k) { o[k] = typeof existingSession === "undefined" ? "undeclared" : String(existingSession.get(k)); });'
                         'callbacksBuilder.hiddenValueCallback("s", JSON.stringify(o));', ["true"])
    wt = fx.tree("gz", who_is, {who_is: (SD, "s", {"true": SUCCESS})})

    def names(tok):
        return hide_run(brief(authenticate(wt, headers=cookie_for(tok)))).replace(uid, "<alice _id>").replace(alice, "<alice userName>")
    stops = fx.scripted("gy", f'nodeState.putShared("username", "{alice}"); action.goTo("true");', ["true"])
    yt = fx.tree("gy", stops, {stops: (SD, "s", {"true": SUCCESS})})
    one = authenticate(mt)[1]["tokenId"]
    log("[names: one journey]", names(one))
    two = authenticate(yt, headers=cookie_for(one))[1]["tokenId"]
    log("[names: second journey under the first]", names(two))
    log("[second journey again]", brief(authenticate(yt, headers=cookie_for(two))))
    log("[first journey again]", brief(authenticate(mt, headers=cookie_for(two))))
    one = authenticate(mt)[1]["tokenId"]
    again = authenticate(mt, headers=cookie_for(one), params={"ForceAuth": "true"})[1]["tokenId"]
    log("[names: the same journey forced]", names(again))
    log("[that journey again]", brief(authenticate(mt, headers=cookie_for(again))))


def gaps():
    log("=== gaps")
    cb = 'callbacksBuilder.textOutputCallback(0, "t");'
    first = "if (callbacks.isEmpty()) { %s } else { %s }"
    FA, NO = {"ForceAuth": "true"}, {"ForceAuth": "false"}

    reader = fx.scripted("gr", SHOW_SESSION, ["true"])
    rt = fx.tree("gr", reader, {reader: (SD, "s", {"true": SUCCESS})})

    def waiting(tag, page=False, must=False):
        who = user(tag)
        s = fx.scripted(tag, first % (cb, f'nodeState.putShared("username", "{who}"); action.goTo("true");'), ["true"])
        if page:
            p = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
            t = fx.tree(tag, p, {p: ("PageNode", "p", {"true": SUCCESS})})
        else:
            t = fx.tree(tag, s, {s: (SD, "s", {"true": SUCCESS})})
        if must:
            path = f"{TREES}/{urllib.parse.quote(t)}"
            doc = call("GET", path)[1]
            doc.pop("_rev", None)
            doc["mustRun"] = True
            log("  mustRun set:", call("PUT", path, doc)[0])
        r = authenticate(t, authenticate(t)[1])
        return t, r[1].get("tokenId") if r[0] == 200 else None

    def show(label, r, was=None):
        tok = r[1].get("tokenId") if isinstance(r[1], dict) else None
        log(f"[{label}]", brief(r), "" if not tok or not was else f"token {'SAME' if tok == was else 'NEW'}")
        return r

    t, mine = waiting("gf")
    other, theirs = waiting("gg")
    # Completing the journey under a session may end that session, so every case mints its own.
    def fresh(tree_):
        return authenticate(tree_, authenticate(tree_)[1])[1]["tokenId"]

    def transition(label, h1, p1, h2, p2):
        tok = fresh(t)
        jar = {"own": cookie_for(tok), "foreign": cookie_for(fresh(other)), None: None}
        r = authenticate(t, headers=jar[h1], params=p1)
        if r[0] == 200 and "authId" in r[1]:
            show(label, authenticate(t, r[1], headers=jar[h2], params=p2), tok)
        else:
            show(label + " (first)", r, tok)
        if h2 == "own":
            show(label + ", then a fresh request with the old session", authenticate(t, headers=jar["own"]), tok)
    own, foreign = "own", "foreign"
    # (what the first request carries) then (what the answer carries)
    for case in (
            ("own+Force, own", own, FA, own, None), ("own+Force, own+Force", own, FA, own, FA),
            ("own+Force, own+false", own, FA, own, NO), ("own+Force, none", own, FA, None, None),
            ("none+Force, own", None, FA, own, None), ("none+Force, own+Force", None, FA, own, FA),
            ("foreign+Force, own", foreign, FA, own, None),
            ("none, own+Force", None, None, own, FA), ("none, own+false", None, None, own, NO),
            ("foreign, own", foreign, None, own, None)):
        transition(*case)
    for value in ("false", "TRUE", ""):
        show(f"own, ForceAuth={value!r}, first request", authenticate(t, headers=cookie_for(fresh(t)), params={"ForceAuth": value}))

    # The empty-token answer: does it use the authId up, and does it look at the callbacks at all?
    for tag, page in (("script", False), ("page", True)):
        t2, tok = waiting("gp" if page else "gn", page=page)
        ck = cookie_for(tok)
        r = authenticate(t2)
        show(f"{tag}: valid answer with own session", authenticate(t2, r[1], headers=ck), tok)
        show(f"{tag}: same authId again, no cookie", authenticate(t2, r[1]), tok)
        r = authenticate(t2)
        show(f"{tag}: callbacks not a list, own session", authenticate(t2, {"authId": r[1]["authId"], "callbacks": "bad"}, headers=ck), tok)
        show(f"{tag}: empty callbacks, own session", authenticate(t2, {"authId": r[1]["authId"], "callbacks": []}, headers=ck), tok)
        show(f"{tag}: then a valid answer, no cookie", authenticate(t2, r[1]), tok)

    # mustRun: the same journey's own session, completed.
    t3, tok = waiting("gm", must=True)
    if tok:
        ck = cookie_for(tok)
        r = authenticate(t3, headers=ck)
        show("mustRun own session, first", r, tok)
        if r[0] == 200 and "authId" in r[1]:
            show("mustRun own session, answered", authenticate(t3, r[1], headers=ck), tok)
            show("mustRun, old session afterwards on another journey", authenticate(rt, headers=ck))

    # A Page with no callbacks whose child routes by the global.
    def page_session(k, src_):
        who = user("gq" + re.sub("[^a-z]", "", k))
        s = fx.scripted("gq-" + k, f'nodeState.putShared("username", "{who}"); action.putSessionProperty("zza", "1"); ' + src_, ["true"])
        p = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
        r = authenticate(fx.tree("gq-" + k, p, {p: ("PageNode", "p", {"true": SUCCESS})}))
        if r[0] != 200 or not r[1].get("tokenId"):
            return brief(r)
        return hide_run(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"]))))
    run({"page global": 'outcome = "true";', "page goTo": 'action.goTo("true");'}, page_session)

    # What a later script sees of a URL node with nothing configured.
    look = ('var ks = []; var it = nodeState.keys().iterator(); while (it.hasNext()) { ks.push(String(it.next())); }'
            'function show(k) { var v = nodeState.get(k); return typeof v + ":" + String(v); }'
            'callbacksBuilder.hiddenValueCallback("seen", JSON.stringify({keys: ks.filter(function (k) { return /Url$/.test(k); }), failure: show("failureUrl"), success: show("successUrl"), absent: show("zznone")}));')

    def cleared(k, chain):
        s = fx.scripted("gu-" + k, look, ["true"])
        nodes, entry, nxt = {s: (SD, "s", {"true": SUCCESS})}, s, s
        for i, (ntype, cfg) in reversed(list(enumerate(chain))):
            entry = fx.node(ntype, cfg)
            nodes[entry] = (ntype, f"n{i}", {"outcome": nxt})
            nxt = entry
        return brief(authenticate(fx.tree("gu-" + k, entry, nodes)))
    F, S = "SetFailureUrlNode", "SetSuccessUrlNode"
    run({"failure none": [(F, {})], "failure set": [(F, {"failureUrl": "/a"})],
         "failure set, none": [(F, {"failureUrl": "/a"}), (F, {})],
         "success none": [(S, {})], "success set, none": [(S, {"successUrl": "/a"}), (S, {})]}, cleared)

    # Arguments.
    u = "https://idp.example.com/authorize"

    def arg(k, src_):
        s = fx.scripted("ga-" + k, src_, ["true"])
        return brief(authenticate(fx.tree("ga-" + k, s, {s: (SD, "s", {"true": SUCCESS})})))

    def red(rest):
        return f'callbacksBuilder.redirectCallback("{u}", {rest});'
    run({"data number": red('7, "GET"'), "data string": red('"x", "GET"'), "data boolean": red('true, "GET"'),
         "data list": red('["x"], "GET"'), "data nested": red('{a: {b: 1}, c: [1], d: null, e: true}, "GET"'),
         "data undefined": red('undefined, "GET"'),
         "status number": red('{}, "GET", 1, "b"'), "status null": red('{}, "GET", null, "b"'),
         "back null": red('{}, "GET", "a", null'), "back object": red('{}, "GET", "a", {}'), "both null": red('{}, "GET", null, null, true'),
         "header NaN": cb + "action.withHeader(NaN);", "header Infinity": cb + "action.withHeader(1/0);",
         "header fraction": cb + "action.withHeader(1.5); action.withStage(1e21); action.withDescription(-0);",
         "header undefined": cb + "action.withHeader(undefined);", "header object": cb + "action.withHeader({a: 1});",
         "header list": cb + 'action.withHeader(["a"]);'}, arg)


def edges():
    log("=== edges")
    cb = 'callbacksBuilder.textOutputCallback(0, "t");'
    first = "if (callbacks.isEmpty()) { %s } else { %s }"
    alice = user("ea")
    aid = fx.created[-1][1].rsplit("/", 1)[-1]
    bob = user("eb")
    bid = fx.created[-1][1].rsplit("/", 1)[-1]
    # Says whose session it is, by comparing its UserId.
    whose = SHOW_SESSION.replace('callbacksBuilder', 'var id = typeof existingSession === "undefined" || existingSession === null ? "" : String(existingSession.get("UserId")); o.user = id === "%s" ? "alice" : id === "%s" ? "bob" : id === "" ? "nobody" : "another"; callbacksBuilder' % (aid, bid), 1)
    reader = fx.scripted("er", whose, ["true"])
    rt = fx.tree("er", reader, {reader: (SD, "s", {"true": SUCCESS})})

    def put_state(**kv):
        return "".join(f'nodeState.putShared("{k}", {json.dumps(v)}); ' for k, v in kv.items())

    def plain(tag, src, outs=("true",)):
        s = fx.scripted(tag, src, list(outs))
        return fx.tree(tag, s, {s: (SD, "s", {"true": SUCCESS})})
    login = put_state(username=alice) + 'action.goTo("true");'
    mt = plain("em", login)

    def mint(tree_=mt, **k):
        return authenticate(tree_, **k)[1]["tokenId"]

    def tell(r, was=None):
        tok = r[1].get("tokenId") if isinstance(r[1], dict) else None
        return brief(r) + ("" if not tok or not was else f" token {'SAME' if tok == was else 'NEW'}")

    # Whose session it is.
    def owner(k, state):
        t = plain("eo-" + k, put_state(**state) + 'action.goTo("true");')
        src = cookie_for(mint())
        r = authenticate(t, headers=src)
        out = brief(r) + "\n    old session: " + hide_run(brief(authenticate(rt, headers=src)))
        if r[0] == 200 and r[1].get("tokenId"):
            out += "\n    new session: " + hide_run(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"]))))
        return out + "\n    without a session: " + brief(authenticate(t))
    run({"nobody": {}, "own _id only": {"_id": aid}, "other _id only": {"_id": bid},
         "own username, other _id": {"username": alice, "_id": bid},
         "other username, own _id": {"username": bob, "_id": aid},
         "other username and _id": {"username": bob, "_id": bid},
         "_id as username": {"username": aid}, "username in capitals": {"username": alice.upper()},
         "blank username": {"username": ""}, "null username": {"username": None}, "space as username": {"username": " "}}, owner)

    # Three journeys on one session.
    t2, t3 = plain("e2", login), plain("e3", login)
    tok = mint(t3, headers=cookie_for(mint(t2, headers=cookie_for(mint()))))
    who_is = plain("ez", 'callbacksBuilder.hiddenValueCallback("s", String(existingSession.get("Service")).split("|").length + " names");')
    log("[three journeys: Service]", brief(authenticate(who_is, headers=cookie_for(tok))))
    for label, t in (("first", mt), ("second", t2), ("third", t3)):
        log(f"[three journeys: {label} again]", brief(authenticate(t, headers=cookie_for(tok))))

    # Odd ForceAuth values.
    for value in ("1", "yes", "0", " true"):
        log(f"[ForceAuth={value!r}, own session]", brief(authenticate(mt, headers=cookie_for(mint()), params={"ForceAuth": value})))
        log(f"[ForceAuth={value!r}, another journey's]", brief(authenticate(t2, headers=cookie_for(mint()), params={"ForceAuth": value})))

    # Waiting inside an inner tree, answered under the outer journey's own session.
    s = fx.scripted("ei", first % (cb, login), ["true"])
    inner = fx.tree("ei-in", s, {s: (SD, "s", {"true": SUCCESS})}, inner_only=True)
    ev = fx.node("InnerTreeEvaluatorNode", {"tree": inner})
    t = fx.tree("ei", ev, {ev: ("InnerTreeEvaluatorNode", "i", {"true": SUCCESS, "false": FAILURE})})
    tok = authenticate(t, authenticate(t)[1])[1]["tokenId"]
    r = authenticate(t)
    for label, body in (("callbacks not a list", {"authId": r[1]["authId"], "callbacks": "bad"}), ("valid", r[1])):
        log(f"[inner tree: {label}, own session]", tell(authenticate(t, body, headers=cookie_for(tok)), tok))
    log("[inner tree: then without the cookie]", tell(authenticate(t, r[1]), tok))

    # An authId alone, for the callbacks not tried before.
    seen = ('callbacksBuilder.hiddenValueCallback("seen", callbacks.isEmpty() + " " + nodeState.get("zzs") + " " + nodeState.get("zzt"));')
    setup = 'if (nodeState.get("zzs") === null) { nodeState.putShared("zzs", "1"); nodeState.putTransient("zzt", "1"); %s } else { ' + seen + " }"

    def alone(k, cfg):
        where, queue = cfg
        s = fx.scripted("ej-" + k, setup % queue, ["true"])
        if where == "inner":
            it = fx.tree("ej-in-" + k, s, {s: (SD, "s", {"true": SUCCESS})}, inner_only=True)
            ev = fx.node("InnerTreeEvaluatorNode", {"tree": it})
            t = fx.tree("ej-" + k, ev, {ev: ("InnerTreeEvaluatorNode", "i", {"true": SUCCESS, "false": FAILURE})})
        elif where == "page":
            p = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
            t = fx.tree("ej-" + k, p, {p: ("PageNode", "p", {"true": SUCCESS})})
        else:
            t = fx.tree("ej-" + k, s, {s: (SD, "s", {"true": SUCCESS})})
        r = authenticate(t)
        return brief(r) if r[0] != 200 else brief(authenticate(t, {"authId": r[1]["authId"]}))
    run({"alone: text output": ("", cb), "alone: choice": ("", 'callbacksBuilder.choiceCallback("c", ["a", "b"], 0, false);'),
         "alone: confirmation": ("", 'callbacksBuilder.confirmationCallback("c", 0, ["a", "b"], 0);'),
         "alone: password": ("", 'callbacksBuilder.passwordCallback("p", false);'),
         "alone: text input": ("", 'callbacksBuilder.textInputCallback("p");'),
         "alone: polling": ("", 'callbacksBuilder.pollingWaitCallback("1000", "w");'),
         "alone: inner tree redirect": ("inner", 'callbacksBuilder.redirectCallback("https://idp.example.com/a", {}, "GET");'),
         "alone: inner tree password": ("inner", 'callbacksBuilder.passwordCallback("p", false);'),
         "alone: password and choice": ("", 'callbacksBuilder.passwordCallback("p", false); callbacksBuilder.choiceCallback("c", ["a", "b"], 0, false);'),
         "alone: two names": ("", 'callbacksBuilder.nameCallback("a"); callbacksBuilder.nameCallback("b");'),
         "alone: name and password": ("", 'callbacksBuilder.nameCallback("n"); callbacksBuilder.passwordCallback("p", false);'),
         "alone: text output and name": ("", cb + 'callbacksBuilder.nameCallback("n");'),
         "alone: text output and redirect": ("", cb + 'callbacksBuilder.redirectCallback("https://idp.example.com/a", {}, "GET");'),
         "alone: redirect and text output": ("", 'callbacksBuilder.redirectCallback("https://idp.example.com/a", {}, "GET");' + cb),
         "alone: hidden and redirect": ("", 'callbacksBuilder.hiddenValueCallback("h", "v"); callbacksBuilder.redirectCallback("https://idp.example.com/a", {}, "GET");'),
         "alone: inner tree name and password": ("inner", 'callbacksBuilder.nameCallback("n"); callbacksBuilder.passwordCallback("p", false);'),
         "alone: inner tree name": ("inner", 'callbacksBuilder.nameCallback("n");'),
         "alone: page name": ("page", 'callbacksBuilder.nameCallback("n");')}, alone)

    # The authId of the answer that logged in, sent again: afterwards, and at the same time.
    t = plain("ek", first % (cb, login))
    r = authenticate(t)
    one = authenticate(t, r[1])
    log("[replay after success]", brief(one), tell(authenticate(t, r[1]), one[1].get("tokenId")))
    # The same under a session, whose user the journey takes: the first answer ends that session.
    ks = plain("ek-s", first % (cb, 'action.goTo("true");'))
    src = cookie_for(mint())
    r = authenticate(ks, headers=src)
    one = authenticate(ks, r[1], headers=src)
    log("[under a session: answer, then replay with the ended cookie]", brief(one), tell(authenticate(ks, r[1], headers=src), one[1].get("tokenId")))
    log("[under a session: replay without a cookie]", brief(authenticate(ks, r[1])))
    # The session arriving with the answer only: the authId sent again was issued before it.
    for label, again in (("the ended cookie", True), ("no cookie", False), ("another session of the same user", None)):
        src = cookie_for(mint())
        r = authenticate(ks)
        one = authenticate(ks, r[1], headers=src)
        h = src if again else cookie_for(mint()) if again is None else None
        log(f"[session on the answer only: replay with {label}]", brief(one), tell(authenticate(ks, r[1], headers=h), one[1].get("tokenId")))
    # Who the journey is for when its two requests carry different sessions.
    bt = plain("eb-m", put_state(username=bob) + 'action.goTo("true");')

    def carried(k, cfg):
        begin, end, name = cfg
        tree_ = plain("ec-" + k, first % (cb, (f'nodeState.putShared("username", "{name}"); ' if name else "") + 'action.goTo("true");'))
        jar = {"A": lambda: cookie_for(mint()), "B": lambda: cookie_for(mint(bt)), None: lambda: None}
        h1 = jar[begin]()
        h2 = h1 if begin == end else jar[end]()
        r = authenticate(tree_, headers=h1)
        r = authenticate(tree_, r[1], headers=h2)
        out = brief(r)
        for label, h in (("first", h1), ("answer's", h2)):
            if h:
                out += f"\n    {label} session: " + hide_run(brief(authenticate(rt, headers=h)))
        if r[0] == 200 and r[1].get("tokenId"):
            out += "\n    new session: " + hide_run(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"]))))
        return out
    run({"carried: A then none": ("A", None, None), "carried: A then B": ("A", "B", None), "carried: none then A": (None, "A", None),
         "carried: A then none, username A": ("A", None, alice), "carried: A then none, username B": ("A", None, bob),
         "carried: A then B, username B": ("A", "B", bob), "carried: A then B, username A": ("A", "B", alice),
         "carried: A then A": ("A", "A", None)}, carried)

    # Three requests, and what a script can see of the remembered user.
    keys = ('var seen = []; var it = nodeState.keys().iterator(); while (it.hasNext()) seen.push(String(it.next())); seen.sort();'
            'callbacksBuilder.hiddenValueCallback("k", seen.join() + " username=" + (nodeState.get("username") === null ? "null" : "set"));')

    def thrice(k, cfg):
        steps = 'var n = nodeState.get("zzn"); if (n === null) { nodeState.putShared("zzn", 1); %s } else if (String(n) === "1") { nodeState.putShared("zzn", 2); %s } else { action.goTo("true"); }' % (keys, keys)
        tree_ = plain("e3-" + k, steps)
        jar = {"A": cookie_for(mint()), "B": cookie_for(mint(bt)), None: None}
        r, out = None, []
        for who_ in cfg:
            r = authenticate(tree_, r and r[1], headers=jar[who_])
            out.append(hide_run(brief(r)))
            if r[0] != 200:
                break
        if r[0] == 200 and r[1].get("tokenId"):
            out.append("new session: " + hide_run(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"])))))
        for who_ in sorted({w for w in cfg if w}):
            out.append(f"{who_} afterwards: " + hide_run(brief(authenticate(rt, headers=jar[who_]))))
        return "\n    ".join(out)
    run({"thrice: none, A, none": (None, "A", None), "thrice: none, A, B": (None, "A", "B"), "thrice: A, none, B": ("A", None, "B"),
         "thrice: A, B, none": ("A", "B", None), "thrice: A, none, none": ("A", None, None), "thrice: A, B, A": ("A", "B", "A")}, thrice)

    # What is written there: the first pass reports it, then leaves `leave` for the answer to find.
    say = ('var u = nodeState.get("username"); var t = typeof existingSession === "undefined" ? null : String(existingSession.get("UserToken"));'
           'callbacksBuilder.hiddenValueCallback("u", (u === null ? "null" : typeof u + " len=" + String(u).length + " userName=" + (String(u) === "%s") + " _id=" + (String(u) === "%s"))'
           ' + " UserToken=" + (t === null ? "none" : t === "%s" ? "userName" : t === "%s" ? "_id" : t === String(u) ? "same" : "other")'
           ' + " shared=" + (nodeState.getObject("username") === null ? "null" : "object") + " objectAttributes=" + nodeState.get("objectAttributes"));') % (alice, aid, alice, aid)

    def written(k, cfg):
        login_as, leave = cfg
        src = cookie_for(mint(plain("ew-m-" + k, put_state(username=login_as) + 'action.goTo("true");')))
        tree_ = plain("ew-" + k, 'if (nodeState.get("zzn") === null) { nodeState.putShared("zzn", 1); %s %s } else { %s }' % (say, leave, say))
        r = authenticate(tree_, headers=src)
        return brief(r) + "\n    answer: " + brief(authenticate(tree_, r[1], headers=src))
    run({"written: userName login": (alice, ""), "written: _id login": (aid, ""), "written: capitals login": (alice.upper(), ""),
         "written: left blank": (alice, 'nodeState.putShared("username", "");'), "written: left null": (alice, 'nodeState.putShared("username", null);'),
         "written: left as another user": (alice, 'nodeState.putShared("username", "%s");' % bob),
         "written: transient other": (alice, 'nodeState.putTransient("username", "%s");' % bob),
         "written: removed": (alice, 'nodeState.remove("username");')}, written)
    r = authenticate(t)
    with ThreadPoolExecutor(2) as pool:
        x, y = pool.map(lambda _: authenticate(t, r[1]), range(2))
    log("[two answers at once]", brief(x), tell(y, x[1].get("tokenId")))
    src = cookie_for(mint())
    with ThreadPoolExecutor(2) as pool:
        x, y = pool.map(lambda _: authenticate(t2, headers=src), range(2))
    log("[two journeys at once under one session]", brief(x), tell(y, x[1].get("tokenId")))

    # Text arguments of other types.
    def text(k, v):
        return brief(authenticate(plain("et-" + k, cb + f"action.withHeader({v});")))
    run({"header String object": 'new String("x")', "header Number object": "new Number(5)", "header function": "function f() { return 1; }",
         "header date": "new Date(0)", "header regexp": "/a/g"}, text)



def alone():
    """An authId sent back without callbacks, after every list of one or two callbacks, and of three from a script at the root."""
    log("=== alone")
    queue = {"R": 'redirectCallback("https://idp.example.com/a", {}, "GET")', "N": 'nameCallback("n")', "H": 'hiddenValueCallback("h", "v")',
             "O": 'textOutputCallback(0, "t")', "I": 'textInputCallback("i")', "P": 'passwordCallback("p", false)',
             "C": 'choiceCallback("c", ["a", "b"], 0, false)', "F": 'confirmationCallback("c", 0, ["a", "b"], 0)'}
    src = ('if (nodeState.get("zzs") === null) { nodeState.putShared("zzs", "1"); nodeState.putTransient("zzt", "1");'
           ' var q = String(requestParameters.get("zzq").get(0)); for (var i = 0; i < q.length; i++) { switch (q.charAt(i)) {'
           + "".join(f' case "{k}": callbacksBuilder.{v}; break;' for k, v in queue.items()) + ' } } }'
           ' else { callbacksBuilder.hiddenValueCallback("seen", callbacks.isEmpty() + " " + nodeState.get("zzs") + " " + nodeState.get("zzt")); }')

    def script(tag):
        return fx.scripted("al-" + tag, src, ["true"])

    def page_of(tag, children):
        return fx.node("PageNode", {"nodes": children, "pageHeader": {}, "pageDescription": {}})

    def child(s):
        return {"_id": s, "nodeType": SD, "displayName": "s"}
    s = script("root")
    root = fx.tree("al-root", s, {s: (SD, "s", {"true": SUCCESS})})
    s = script("inner")
    it = fx.tree("al-in", s, {s: (SD, "s", {"true": SUCCESS})}, inner_only=True)
    ev = fx.node("InnerTreeEvaluatorNode", {"tree": it})
    inner = fx.tree("al-inner", ev, {ev: ("InnerTreeEvaluatorNode", "i", {"true": SUCCESS, "false": FAILURE})})
    p = page_of("page", [child(script("page"))])
    page = fx.tree("al-page", p, {p: ("PageNode", "p", {"true": SUCCESS})})
    uc = fx.node("UsernameCollectorNode", {})
    p = page_of("two", [{"_id": uc, "nodeType": "UsernameCollectorNode", "displayName": "u"}, child(script("two"))])
    two = fx.tree("al-two", p, {p: ("PageNode", "p", {"true": SUCCESS})})
    ones = list(queue)
    pairs = [a + b for a in ones for b in ones]
    threes = [a + b for a in pairs for b in ones]
    paged = [q for q in ones + pairs if "R" not in q]
    for label, tree_, lists in (("root", root, ones + pairs + threes), ("inner tree", inner, ones + pairs), ("page", page, paged), ("page after a username collector", two, paged)):
        def one(q, tree_=tree_):
            r = authenticate(tree_, params={"zzq": q})
            sent = len(r[1].get("callbacks", [])) if r[0] == 200 else None
            return f"{sent} sent, then " + (brief(authenticate(tree_, {"authId": r[1]["authId"]})) if r[0] == 200 else brief(r))
        with ThreadPoolExecutor(8) as ex:
            outs = dict(zip(lists, ex.map(lambda q: guarded(lambda k, v: one(v), q, q), lists)))
        kinds = {}
        for q, out in outs.items():
            kinds.setdefault(re.sub(r"^\d+ sent", "n sent" if out.startswith(str(len(q) + ("collector" in label)) + " ") else "UNEXPECTED COUNT", out), []).append(q)
        for out, qs in kinds.items():
            log(f"[{label}: {len(qs)} lists] {out}\n    {' '.join(qs)}")


def again():
    """An authId sent back without callbacks: Pages of collectors, and a message left by the first pass."""
    log("=== again")
    who = user("ag")

    def values(b):
        return [(c["type"], [i.get("value") for i in c.get("input", [])]) for c in b.get("callbacks", [])]

    def tell(r):
        extra = {k: v for k, v in safe(r[1]).items() if k not in ("callbacks", "authId", "tokenId")} if isinstance(r[1], dict) else r[1]
        policies = [o["value"] for c in (r[1].get("callbacks", []) if isinstance(r[1], dict) else []) for o in c.get("output", []) if o["name"] == "failedPolicies" and o["value"]]
        return hide_run(f"HTTP {r[0]} {json.dumps(values(r[1])) if isinstance(r[1], dict) else ''} rest={json.dumps(extra)} failedPolicies={json.dumps(policies)}")

    def seen_after(tag):
        s = fx.scripted("ag-s-" + tag, 'callbacksBuilder.hiddenValueCallback("s", "username=" + (nodeState.get("username") === null ? "null" : String(nodeState.get("username"))) + " password=" + (nodeState.get("password") === null ? "null" : "set"));', ["true"])
        return s

    kinds = {"username": ("UsernameCollectorNode", {}), "password": ("PasswordCollectorNode", {}),
             "validated username": ("ValidatedUsernameNode", {"usernameAttribute": "userName", "validateInput": True}),
             "validated password": ("ValidatedPasswordNode", {"passwordAttribute": "password", "validateInput": True}),
             "unvalidated username": ("ValidatedUsernameNode", {"usernameAttribute": "userName", "validateInput": False}),
             "unvalidated password": ("ValidatedPasswordNode", {"passwordAttribute": "password", "validateInput": False})}

    def collectors(k, cfg):
        children, answers, bare = cfg
        ids = [(kinds[c][0], fx.node(*kinds[c])) for c in children]
        end = seen_after(k)
        if len(ids) == 1 and k.startswith("alone:"):
            t = fx.tree("ag-" + k, ids[0][1], {ids[0][1]: (ids[0][0], "c", {"outcome": end}), end: (SD, "s", {"true": SUCCESS})})
        else:
            pg = fx.node("PageNode", {"nodes": [{"_id": i, "nodeType": ty, "displayName": ty} for ty, i in ids], "pageHeader": {}, "pageDescription": {}})
            t = fx.tree("ag-" + k, pg, {pg: ("PageNode", "p", {"outcome": end}), end: (SD, "s", {"true": SUCCESS})})
        r = authenticate(t)
        out = ["shown: " + tell(r)]
        for step in answers:
            b = json.loads(json.dumps(r[1]))
            for c, v in zip(b["callbacks"], step):
                c["input"][0]["value"] = v
            r = authenticate(t, b)
            out.append(f"answered {hide_run(json.dumps(step))}: " + tell(r))
        for _ in range(bare):
            if r[0] != 200 or "authId" not in r[1]:
                break
            r = authenticate(t, {"authId": r[1]["authId"]})
            out.append("authId alone: " + tell(r))
        if r[0] == 200 and "callbacks" in r[1] and len(r[1]["callbacks"]) == len(children):
            b = json.loads(json.dumps(r[1]))
            for c, ty in zip(b["callbacks"], children):
                c["input"][0]["value"] = "Zz-passw0rd-1!" if "password" in ty else who + ("x" if "validated" in ty else "")
            out.append("then answered in full: " + tell(authenticate(t, b)))
        return "\n    ".join(out)
    pw = "Zz-passw0rd-1!"
    run({"page U+P, first display": (["username", "password"], [], 1), "page U+P, blank password": (["username", "password"], [[who, ""]], 2),
         "page U+P, blank username": (["username", "password"], [["", pw]], 1), "page U+P, both blank": (["username", "password"], [["", ""]], 1),
         "page U, first display": (["username"], [], 1), "page U, blank": (["username"], [[""]], 1),
         "page P, first display": (["password"], [], 1), "page P, blank": (["password"], [[""]], 1),
         "page VU+VP, first display": (["validated username", "validated password"], [], 1),
         "page VU+VP, taken and weak": (["validated username", "validated password"], [[who, "a"]], 2),
         "page VU+VP, weak password": (["validated username", "validated password"], [[who + "y", "a"]], 2),
         "alone: username, first display": (["username"], [], 1), "alone: username, blank": (["username"], [[""]], 1),
         "alone: validated username, taken": (["validated username"], [[who]], 1),
         "alone: validated password, weak": (["validated password"], [["a"]], 1),
         "alone: unvalidated username": (["unvalidated username"], [], 1), "alone: unvalidated password": (["unvalidated password"], [], 1),
         "page of unvalidated": (["unvalidated username", "unvalidated password"], [], 1), "alone: password, first display": (["password"], [], 1)}, collectors)

    # A message the first pass set, when the browser comes back with the authId alone.
    def message(k, cfg):
        page, cb, then = cfg
        s = fx.scripted("ag-" + k, 'if (nodeState.get("zzn") === null) { nodeState.putShared("zzn", 1); %s action.withErrorMessage("zz first"); } else { %s }' % (cb, then), ["true", "false"])
        ends = {"true": SUCCESS, "false": FAILURE}
        if page:
            pg = fx.node("PageNode", {"nodes": [{"_id": s, "nodeType": SD, "displayName": "s"}], "pageHeader": {}, "pageDescription": {}})
            t = fx.tree("ag-" + k, pg, {pg: ("PageNode", "p", ends)})
        else:
            t = fx.tree("ag-" + k, s, {s: (SD, "s", ends)})
        r = authenticate(t)
        return "answered: " + brief(authenticate(t, r[1])) + "\n    authId alone: " + brief(authenticate(t, {"authId": authenticate(t)[1]["authId"]}))
    red, text = 'callbacksBuilder.redirectCallback("https://idp.example.com/a", {}, "GET");', 'callbacksBuilder.textOutputCallback(0, "t");'
    run({"message, redirect, goto false": (False, red, 'action.goTo("false");'), "message, text, goto false": (False, text, 'action.goTo("false");'),
         "message, text, assign false": (False, text, 'outcome = "false";'), "message, page, goto false": (True, text, 'action.goTo("false");'),
         "message, own message second": (False, text, 'action.goTo("false").withErrorMessage("zz second");'),
         "message, session property too": (False, 'action.putSessionProperty("zza", "1"); ' + text, 'nodeState.putShared("username", "%s"); action.goTo("true");' % who)}, message)

    # The first pass's session property, header and lifetimes, on the same return.
    reader = fx.scripted("ag-reader", SHOW_SESSION, ["true"])
    rt = fx.tree("ag-reader", reader, {reader: (SD, "s", {"true": SUCCESS})})

    def prop(k, bare):
        s = fx.scripted("ag-" + k, 'if (nodeState.get("zzn") === null) { nodeState.putShared("zzn", 1); action.putSessionProperty("zza", "1"); %s } else { nodeState.putShared("username", "%s"); action.goTo("true"); }' % (text, who), ["true"])
        t = fx.tree("ag-" + k, s, {s: (SD, "s", {"true": SUCCESS})})
        r = authenticate(t)
        r = authenticate(t, {"authId": r[1]["authId"]} if bare else r[1])
        return brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"]))) if r[1].get("tokenId") else brief(r)
    run({"session property, answered": False, "session property, authId alone": True}, prop)


def audit():
    """Whom the tree record names. Shared `username` and `_id` hold alice's userName, capitals or _id, or bob's."""
    log("=== audit")
    begun = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 60))
    alice = user("Au-a")
    aid = fx.created[-1][1].rsplit("/", 1)[-1]
    bob = user("Au-b")
    bid = fx.created[-1][1].rsplit("/", 1)[-1]
    text = 'callbacksBuilder.textOutputCallback(0, "t");'
    logins = {}
    for k, v in {"name": alice, "capitals": alice.upper(), "small": alice.lower(), "_id": aid}.items():
        s = fx.scripted("au-m-" + k, f'nodeState.putShared("username", "{v}"); action.goTo("true");', ["true"])
        logins[k] = fx.tree("au-m-" + k, s, {s: (SD, "s", {"true": SUCCESS})})
    puts = {"": "", "NAME": f'nodeState.putShared("username", "{alice.upper()}");', "_id": f'nodeState.putShared("username", "{aid}");',
            "bob's _id": f'nodeState.putShared("_id", "{bid}");', "bob, alice's _id": f'nodeState.putShared("username", "{bob}"); nodeState.putShared("_id", "{aid}");',
            "name": f'nodeState.putShared("username", "{alice}");', "_id, bob's _id": f'nodeState.putShared("username", "{aid}"); nodeState.putShared("_id", "{bid}");'}
    cases = {f"no session, {k}": (None, k, None) for k in ("name", "NAME", "_id", "bob, alice's _id")}
    for login in logins:
        for k in ("", "name", "NAME", "_id", "bob's _id"):
            cases[f"{login} login, {k or 'untouched'}"] = (login, k, True)
        for k in puts:
            cases[f"{login} login, {k or 'untouched'}, answered without the cookie"] = (login, k, False)
    trees = {}

    def one(k, cfg):
        login, put, carry = cfg
        n = str(list(cases).index(k))
        s = fx.scripted("au-" + n, 'if (callbacks.isEmpty()) { %s %s } else { action.goTo("true"); }' % (puts[put], text), ["true"])
        t = trees[k] = fx.tree("au-" + n, s, {s: (SD, "s", {"true": SUCCESS})})
        src = cookie_for(authenticate(logins[login])[1]["tokenId"]) if login else None
        r = authenticate(t, authenticate(t, headers=src)[1], headers=src if carry else None)
        return brief(r)
    answers = {}
    with ThreadPoolExecutor(4) as ex:
        for k, out in zip(cases, ex.map(lambda k: guarded(one, k, cases[k]), cases)):
            answers[k] = out
    names = {alice: "userName", alice.upper(): "CAPITALS", alice.lower(): "small", aid: "_id", bob: "bob", bid: "bob's _id"}

    def spell(v):
        return names.get(v, "none" if v is None else "other")
    found = {}
    for _ in range(12):
        time.sleep(15)
        got = subprocess.run(["aic", "--no-prompt", "logs", "query", '/payload/eventName eq "AM-TREE-LOGIN-COMPLETED"', "--begin", begun, "--source", "am-authentication"],
                             cwd=os.environ["AIC_REPO"], capture_output=True, text=True)
        rows = []
        try:
            doc = json.loads(got.stdout)
            rows = doc if isinstance(doc, list) else doc.get("result", [])
        except ValueError:
            rows = [json.loads(line) for line in got.stdout.splitlines() if line.startswith("{")]
        for row in rows:
            pay = row.get("payload", row)
            info = (pay.get("entries") or [{}])[0].get("info", {})
            found[info.get("treeName")] = pay
        if all(t in found for t in list(trees.values()) + list(logins.values())):
            break
    if not found:
        log("no log rows:", got.stderr[-300:])
    for k, t in {**{f"login by {k}": t for k, t in logins.items()}, **trees}.items():
        pay = found.get(t)
        row = "no record" if pay is None else f"{pay.get('result')} principal={[spell(p) for p in pay.get('principal') or []]} userId=" + spell(re.sub(r"^id=([^,]*),.*$", r"\1", pay.get("userId") or "") or None)
        log(f"[{k}] {answers.get(k, '')[:60]} | {row}")


def renamed():
    """A user renamed while their session lives: which username may the next journey finish with?"""
    log("=== renamed")

    def put(tag, value):
        src = "" if value is None else f'nodeState.putShared("username", "{value}"); '
        s = fx.scripted(tag, src + 'action.goTo("true");', ["true"])
        return fx.tree(tag, s, {s: (SD, "s", {"true": SUCCESS})})
    reader = fx.scripted("rn-r", 'callbacksBuilder.hiddenValueCallback("s", typeof existingSession === "undefined" ? "undeclared" : JSON.stringify([existingSession.get("UserToken"), existingSession.get("UserId"), nodeState.get("username")].map(String)));', ["true"])
    rt = fx.tree("rn-r", reader, {reader: (SD, "s", {"true": SUCCESS})})

    def one(k, cfg):
        login, taken = cfg
        tag = f"rn{'i' if login == '_id' else 'n'}{'t' if taken else ''}"
        old = fx.name("u-" + tag)
        uid = fx.idm_user({"userName": old, "givenName": "Zz", "sn": "S", "mail": old + "@example.com"})
        new = old + "-new"
        spell = lambda text: str(text).replace(new, "NEW").replace(old, "OLD").replace(uid, "ID")
        mt = put(tag + "-m", uid if login == "_id" else old)
        made = {w: authenticate(mt)[1]["tokenId"] for w in ("old", "new", "CAPITALS", "_id", "untouched", "read")}
        r = call("PATCH", f"/openidm/managed/alpha_user/{uid}", [{"operation": "replace", "field": "/userName", "value": new}], api="resource=1.0")
        out = f"rename {r[0]}"
        if taken:
            fx.idm_user({"userName": old, "givenName": "Zz", "sn": "S", "mail": "zz-second@example.com"})
        time.sleep(3)
        sent = {"old": old, "new": new, "CAPITALS": new.upper(), "_id": uid, "untouched": None}
        for w, value in sent.items():
            t = put(f"{tag}-{w}", value)
            head = cookie_for(made[w])
            r = authenticate(t, headers=head)
            out += f"\n    {w}: " + brief(r)
            if r[0] == 200 and r[1].get("tokenId"):
                out += " | new session " + spell(brief(authenticate(rt, headers=cookie_for(r[1]["tokenId"]))))
            out += " | no session " + brief(authenticate(t))
        return out + "\n    reads: " + spell(brief(authenticate(rt, headers=cookie_for(made["read"]))))
    run({"by name": ("name", False), "by _id": ("_id", False), "by name, the old name taken": ("name", True)}, lambda k, cfg: hide_run(one(k, cfg)))


try:
    for name in ("true", "false", "other", "next"):
        MARKS[name] = fx.script("mark-" + name, f'callbacksBuilder.hiddenValueCallback("route", "{name}");')
    for g in want:
        {"session": session, "outcome": outcome, "response": response, "failure": failure, "redirect": redirect, "mustrun": mustrun, "nested": nested, "resume": resume, "gaps": gaps, "upgrade": upgrade, "edges": edges, "alone": alone, "again": again, "audit": audit, "renamed": renamed}[g]()
finally:
    bad = [line for line in fx.cleanup() if "get-after=404" not in line]
    log("--- cleanup:", len(fx.created), "objects,", len(bad), "not confirmed gone")
    for line in bad:
        log("   ", line)
PY
