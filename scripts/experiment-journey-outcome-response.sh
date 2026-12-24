#!/usr/bin/env bash
# experiment-journey-outcome-response.sh [session|outcome|response|failure|redirect|mustrun ...]
#
# Questions, for a next-gen scripted decision node:
#   outcome   does the script's global `outcome` route the node, which values count, and what wins
#             when `action.goTo` is called as well?
#   response  where do `withHeader`, `withStage` and `withDescription` appear, and for how long?
#   failure   what does a failed journey answer when a failure URL is set, by SetFailureUrlNode or by
#             a script writing shared state?
#   redirect  what does a RedirectCallback look like on the wire, and how is it answered?
#   mustrun   what does the tree's `mustRun` change, with and without a session?
#
# Method: throwaway trees whose outcomes `true` / `false` / `other` each lead to their own scripted
# node that names itself in a HiddenValueCallback, so the route taken is read from the response and
# cannot be confused with a failed journey. Each group has a `goTo` control.
# Objects are zzr6-*, deleted on exit, deletion confirmed by a GET.

set -uo pipefail
export EXPERIMENT_PREFIX="${EXPERIMENT_PREFIX:-zzr6}"
# shellcheck disable=SC1091  # the prelude is checked on its own
. "$(dirname "${BASH_SOURCE[0]}")/experiment-journey-prelude.sh"

GROUPS_WANTED="${*:-session outcome response failure redirect mustrun}"
export GROUPS_WANTED
python3 - <<'PY' 2>&1 | "$REDACT" --redact
import json, os, time, urllib.error, urllib.parse, urllib.request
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


def run(cases, work):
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


try:
    for name in ("true", "false", "other", "next"):
        MARKS[name] = fx.script("mark-" + name, f'callbacksBuilder.hiddenValueCallback("route", "{name}");')
    for g in want:
        {"session": session, "outcome": outcome, "response": response, "failure": failure, "redirect": redirect, "mustrun": mustrun}[g]()
finally:
    bad = [line for line in fx.cleanup() if "get-after=404" not in line]
    log("--- cleanup:", len(fx.created), "objects,", len(bad), "not confirmed gone")
    for line in bad:
        log("   ", line)
PY
