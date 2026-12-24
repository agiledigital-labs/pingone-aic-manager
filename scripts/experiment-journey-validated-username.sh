#!/usr/bin/env bash
# experiment-journey-validated-username.sh [answers|state|attributes|page|names|resume|inner|scripted|siblings|lists ...]
#
# ValidatedUsernameNode with validateInput true (docs/api/25-journey-runtime.md):
#   - the callback it sends, whole;
#   - which answers it sends back, with what failedPolicies and which value;
#   - what a validate-only answer does, passing and failing;
#   - what it leaves in shared and transient state, and over existing state;
#   - the same beside a password collector on a Page;
#   - usernameAttribute naming another property;
#   - which spellings of a taken name are taken;
#   - what an accepted name leaves when its Page is refused and resumed by authId alone;
#   - whose schema an inner tree reads: its own identityResource or the outer tree's;
#   - the callback a script builds itself;
#   - the same beside an ordinary username collector on a Page;
#   - how JSON.stringify writes the list each callback getter returns.
#
# Controls: every answer is also given with validateInput false, which accepts all of them.
# Objects are zzr6-*, deleted on exit, deletion confirmed by a GET.

set -uo pipefail
export EXPERIMENT_PREFIX="${EXPERIMENT_PREFIX:-zzr6}"
# shellcheck disable=SC1091  # the prelude is checked on its own
. "$(dirname "${BASH_SOURCE[0]}")/experiment-journey-prelude.sh"

GROUPS_WANTED="${*:-answers state attributes page names resume inner scripted siblings lists}"
export GROUPS_WANTED
python3 - <<'PY' 2>&1 | "$REDACT" --redact
import json, os, time, uuid
from concurrent.futures import ThreadPoolExecutor
from experiment_journey_lib import REALM, SUCCESS, Fixture, authenticate as once, call, log, token

fx = Fixture("vu")
want = os.environ["GROUPS_WANTED"].split()
token()
VU, SD, PAGE, PW = "ValidatedUsernameNode", "ScriptedDecisionNode", "PageNode", "PasswordCollectorNode"
SHOW = 'callbacksBuilder.hiddenValueCallback("state", JSON.stringify({username: nodeState.get("username"), attributes: nodeState.get("objectAttributes"), object: nodeState.getObject("objectAttributes"), mail: nodeState.get("mail")}));'


def authenticate(tree, *a, **k):
    for wait in (1, 3, 6, 0):
        r = once(tree, *a, **k)
        if not (r[0] == 400 and "No Configuration" in json.dumps(r[1])):
            return r
        time.sleep(wait)
    return r


def tree(tag, config, before=None, page=False, password=(PW, {})):
    show = fx.scripted("show-" + tag, SHOW, ["true"])
    nid = fx.node(VU, config)
    nodes = {}
    entry = nid
    if page:
        pw = fx.node(*password)
        entry = fx.node(PAGE, {"nodes": [{"_id": nid, "nodeType": VU, "displayName": "u"},
                                         {"_id": pw, "nodeType": password[0], "displayName": "p"}],
                               "pageHeader": {}, "pageDescription": {}})
        nodes[entry] = (PAGE, "page", {"outcome": show})
    else:
        nodes[nid] = (VU, "username", {"outcome": show})
    nodes[show] = (SD, "show", {"true": SUCCESS})
    if before:
        first = fx.scripted("before-" + tag, before, ["true"])
        nodes[first] = (SD, "before", {"true": entry})
        entry = first
    return fx.tree(tag, entry, nodes)


def brief(r):
    st, b, _ = r
    out = []
    for c in b.get("callbacks", []) if isinstance(b, dict) else []:
        o = {x["name"]: x.get("value") for x in c["output"]}
        o.pop("policies", None)
        out.append([c["type"], o, [(i["name"], i["value"]) for i in c.get("input", [])]])
    return f"HTTP {st} " + (json.dumps(out, ensure_ascii=False) if out else json.dumps({k: v for k, v in b.items() if k not in ("authId", "tokenId")}))


def answer(r, value, only=None, password=None):
    b = json.loads(json.dumps(r[1]))
    cb = b["callbacks"][0]
    cb["input"][0]["value"] = value
    if only is not None and len(cb["input"]) > 1:
        cb["input"][1]["value"] = only
    if password is not None:
        b["callbacks"][1]["input"][0]["value"] = password
    return b


on = {"usernameAttribute": "userName", "validateInput": True}
off = {"usernameAttribute": "userName", "validateInput": False}


def user(name):
    fx.idm_user({"userName": name, "givenName": "Zz", "sn": "S", "mail": f"{len(fx.created)}.{fx.run[:12]}@example.com"})
    return name


def answers():
    taken = user(fx.name("taken"))
    log("=== the callback")
    t, t0, p = tree("on", on), tree("off", off), tree("page", on, page=True)
    log(json.dumps(authenticate(t)[1]["callbacks"], indent=1))
    log("[page first]", brief(authenticate(p)))
    values = {"empty": "", "blank": " ", "two spaces": "  ", "ab": "ab", "space": "has space!", "slash": "a/b", "taken": taken,
              "taken in capitals": taken.upper(), "taken and a space": taken + " ", "255": "u" * 255, "256": "u" * 256,
              "slash and 256": "/" + "u" * 256, "quote": 'a"b\\c', "accent": "zoë", "null": None, "number": 12, "false": False}

    def one(item):
        k, v = item
        lines = []
        for label, tr, kw in (("node", t, {}), ("validate only", t, {"only": True}), ("page", p, {"password": "x"}),
                              ("page, no password", p, {"password": ""}), ("validateInput false", t0, {})):
            lines.append(f"    {label}: {brief(authenticate(tr, answer(authenticate(tr), v, **kw)))}".replace("u" * 255, "<u*255>"))
        return "\n".join([f"[{k}]"] + lines)

    log("=== answers")
    with ThreadPoolExecutor(4) as ex:
        for line in ex.map(one, values.items()):
            log(line)
    log("=== a second answer")
    r = authenticate(t, answer(authenticate(t), "a/b"))
    log("[refused then good]", brief(authenticate(t, answer(r, "fine"))))
    r = authenticate(t, answer(authenticate(t), "fine", only=True))
    log("[validate only, then the value it holds]", brief(authenticate(t, r[1])))
    log("[validate only, then false]", brief(authenticate(t, answer(r, "fine", only=False))))
    r = authenticate(t, answer(authenticate(t), "a/b"))
    log("[refused, authId alone]", brief(authenticate(t, {"authId": r[1]["authId"]})))
    r = authenticate(t, answer(authenticate(t), "a/b"))
    log("[refused, sent back untouched]", brief(authenticate(t, r[1])))


def state():
    log("=== over state")
    for label, before in {
        "username": 'nodeState.putShared("username", "before"); action.goTo("true");',
        "shared attributes": 'nodeState.putShared("objectAttributes", {userName: "before", mail: "m@example.com"}); action.goTo("true");',
        "transient attributes": 'nodeState.putTransient("objectAttributes", {userName: "before", mail: "m@example.com"}); action.goTo("true");',
        "attributes a string": 'nodeState.putShared("objectAttributes", "text"); action.goTo("true");',
        "attributes a list": 'nodeState.putShared("objectAttributes", ["a"]); action.goTo("true");',
    }.items():
        for mode, config in (("on", on), ("off", off)):
            tr = tree(f"{label}-{mode}", config, before)
            r = authenticate(tr)
            log(f"[{label}, {mode}]", brief(r))
            log("    answered:", brief(authenticate(tr, answer(r, "after"))))


def attributes():
    log("=== another attribute")
    for attribute in ("mail", "givenName", "frIndexedString1", "zzNoSuch"):
        tr = tree("attr-" + attribute, {"usernameAttribute": attribute, "validateInput": True})
        r = authenticate(tr)
        log(f"[{attribute}]", brief(r))
        if r[0] == 200:
            first = json.loads(json.dumps(r[1]["callbacks"][0]))
            log("    policies:", json.dumps([o["value"] for o in first["output"] if o["name"] == "policies"])[:900])
            for v in ("", "notmail", "ok@example.com"):
                log(f"    {v!r}:", brief(authenticate(tr, answer(r if v == "" else authenticate(tr), v))))
        plain = tree("plain-" + attribute, {"usernameAttribute": attribute, "validateInput": False})
        r = authenticate(plain)
        log("    not validated:", brief(r))
        if r[0] == 200:
            log("    not validated, answered:", brief(authenticate(plain, answer(r, "zz"))))
    log("[no validateInput]", brief(authenticate(tree("default", {"usernameAttribute": "userName"}))))


def page():
    log("=== validate only in a page")
    tr = tree("page-only", on, page=True)
    for value in ("fine", "a/b"):
        for password in ("x", ""):
            r = authenticate(tr, answer(authenticate(tr), value, only=True, password=password))
            log(f"[{value}, password {password!r}]", brief(r))
            log("    then for real:", brief(authenticate(tr, answer(r, "good", only=False, password="x"))))
    r = authenticate(tr, answer(authenticate(tr), "a/b", password="x"))
    log("[refused, then good without a password]", brief(authenticate(tr, answer(r, "good", password=""))))
    log("[refused, authId alone]", brief(authenticate(tr, {"authId": r[1]["authId"]})))


def names():
    log("=== spellings of a taken name")
    tr = tree("names", on)
    base = user(f"zz {fx.run} one")
    wide = user(f"zz {fx.run}  two")
    accent = user(f"zz{fx.run}\u00e9")
    for label, value in {"as stored": base, "leading space": " " + base, "trailing spaces": base + "  ",
                         "inner double": base.replace(" one", "  one"), "inner tab": base.replace(" one", "\tone"),
                         "stored double, as stored": wide, "stored double, sent single": wide.replace("  ", " "),
                         "no-break space": base.replace(" one", "\u00a0one"), "inner space gone": base.replace(" one", "one"),
                         "accent": accent, "accent decomposed": accent.replace("\u00e9", "e\u0301"),
                         "accent capital": accent.replace("\u00e9", "\u00c9"), "accent dropped": accent.replace("\u00e9", "e"),
                         "full-width": base.replace("one", "\uff4fne"), "asterisk": base[:-1] + "*"}.items():
        r = authenticate(tr, answer(authenticate(tr), value))
        first = r[1]["callbacks"][0]
        failed = [o["value"] for o in first["output"] if o["name"] == "failedPolicies"]
        log(f"[{label}]", "accepted" if first["type"] == "HiddenValueCallback" else failed)
        if label in ("leading space", "inner double", "inner tab", "accent decomposed", "full-width"):
            uid = str(uuid.uuid4())
            path = f"/openidm/managed/{REALM}_user/{uid}"
            fx.track("user", path)
            st, b, _ = call("PUT", path, {"userName": value, "givenName": "Zz", "sn": "S", "mail": "n@example.com"},
                            api="resource=1.0", headers={"If-None-Match": "*"})
            log("    created over REST:", st, json.dumps(b.get("detail")) if st != 201 else "")


def resume():
    log("=== an accepted name after its page is refused and resumed")
    text = {"usernameAttribute": "frIndexedString1", "validateInput": True}
    for label, config in (("validated", text), ("validateInput false", {**text, "validateInput": False})):
        tr = tree("resume-" + label[-5:], config, page=True)
        first = authenticate(tr)
        log(f"[{label}: untouched page, blank name]", brief(authenticate(tr, answer(first, "", password="x"))))
        refused = authenticate(tr, answer(first, "old", password=""))
        log(f"[{label}: old, no password]", brief(refused))
        log("    then blank name and a password:", brief(authenticate(tr, answer(refused, "", password="x"))))
        log("    then new name and a password:", brief(authenticate(tr, answer(refused, "new", password="x"))))
        again = authenticate(tr, {"authId": refused[1]["authId"]})
        log("    then authId alone:", brief(again))
        log("        then blank name and a password:", brief(authenticate(tr, answer(again, "", password="x"))))
        log("        then new name and a password:", brief(authenticate(tr, answer(again, "new", password="x"))))
        log("    the first authId, blank name and a password:", brief(authenticate(tr, answer(first, "", password="x"))))
    log("=== replay")
    tr = tree("replay", on)
    first = authenticate(tr)
    for i in (1, 2):
        log(f"[the same answer to the same authId, {i}]", brief(authenticate(tr, answer(first, "again"))))
    log("=== with a validated password")
    vpw = ("ValidatedPasswordNode", {"passwordAttribute": "password", "validateInput": False})
    tr = tree("vpw", on, page=True, password=vpw)
    r = authenticate(tr)
    log("[first]", brief(r)[:600])
    r = authenticate(tr, answer(r, "a/b", password="x"))
    log("[refused]", brief(r)[:600])
    log("    then authId alone:", brief(authenticate(tr, {"authId": r[1]["authId"]}))[:600])
    log("=== with a validated password that validates")
    tr = tree("vpwon", on, page=True, password=("ValidatedPasswordNode", {"passwordAttribute": "password", "validateInput": True}))
    r = authenticate(tr, answer(authenticate(tr), "a/b", password="x"))
    log("[refused]", brief(r)[:900])
    log("    then authId alone:", brief(authenticate(tr, {"authId": r[1]["authId"]}))[:900])


def inner():
    log("=== whose schema an inner tree reads")
    IT = "InnerTreeEvaluatorNode"
    role = f"managed/{REALM}_role"
    user_type = f"managed/{REALM}_user"
    for attribute in ("name", "userName"):  # `name` is a role's property, `userName` a user's
        config = {"usernameAttribute": attribute, "validateInput": True}
        nid = fx.node(VU, config)
        root = fx.tree(f"root-role-{attribute}", nid, {nid: (VU, "u", {"outcome": SUCCESS})}, resource=role)
        log(f"[role tree, {attribute}]", brief(authenticate(root))[:300])
        for outer, own in ((user_type, role), (role, user_type)):
            tag = f"{attribute}-{outer[-4:]}-{own[-4:]}"
            nid = fx.node(VU, config)
            child = fx.tree("in-" + tag, nid, {nid: (VU, "u", {"outcome": SUCCESS})}, resource=own)
            it = fx.node(IT, {"tree": child})
            show = fx.scripted("show-" + tag, SHOW, ["true"])
            tr = fx.tree("out-" + tag, it, {it: (IT, "i", {"true": show, "false": SUCCESS}), show: (SD, "show", {"true": SUCCESS})}, resource=outer)
            first = authenticate(tr)
            log(f"[outer {outer[-4:]}, inner {own[-4:]}, {attribute}]", brief(first)[:300])
            if first[0] == 200:
                for i in (1, 2):
                    log(f"    answered, {i}:", brief(authenticate(tr, answer(first, "zz inner"))))


def scripted():
    log("=== the callback a script builds")
    for only in ("false", "true"):
        source = f"""if (callbacks.isEmpty()) callbacksBuilder.validatedUsernameCallback("User", {{}}, {only});
            else callbacksBuilder.hiddenValueCallback("state", JSON.stringify(callbacks.getValidatedUsernameCallbacks()));"""
        nid = fx.scripted("built-" + only, source, ["true"])
        tr = fx.tree("built-" + only, nid, {nid: (SD, "s", {"true": SUCCESS})})
        first = authenticate(tr)
        log(f"[validateOnly {only}]", brief(first))
        for flag in (False, True):
            log(f"    answered, validateOnly {flag}:", brief(authenticate(tr, answer(first, "zz", only=flag))))


def siblings():
    log("=== beside an ordinary username collector")
    for label, config in (("userName", on), ("optional", {"usernameAttribute": "frIndexedString1", "validateInput": True})):
        tr = tree("sib-" + label, config, page=True, password=("UsernameCollectorNode", {}))
        first = authenticate(tr)
        log(f"[{label}: first]", brief(first))
        log("    both answered:", brief(authenticate(tr, answer(first, "zz one", password="zz two"))))
        for name, args in {"only asking": ("zz one", True), "refused": ("a/b" if label == "userName" else 5, False)}.items():
            if args[0] == 5:
                continue
            r = authenticate(tr, answer(first, args[0], only=args[1], password="zz two"))
            log(f"[{label}: {name}, sibling answered]", brief(r))
            log("    sent back as it came, not only asking:", brief(authenticate(tr, answer(r, "zz one", only=False))))
            log("    sibling blank:", brief(authenticate(tr, answer(r, "zz one", only=False, password=""))))
            log("    sibling changed:", brief(authenticate(tr, answer(r, "zz one", only=False, password="zz three"))))
        r = authenticate(tr, answer(first, "zz one", password=""))
        log(f"[{label}: sibling blank]", brief(r))
        if r[0] == 200 and len(r[1].get("callbacks", [])) == 2:
            log("    then answered:", brief(authenticate(tr, answer(r, "zz one", password="zz two"))))


def lists():
    log("=== JSON.stringify of each getter's list")
    built = {
        "getNameCallbacks": 'nameCallback("N")', "getPasswordCallbacks": 'passwordCallback("P", false)',
        "getTextInputCallbacks": 'textInputCallback("T")', "getChoiceCallbacks": 'choiceCallback("C", ["a", "b"], 0, false)',
        "getStringAttributeInputCallbacks": 'stringAttributeInputCallback("s", "S", "v", false)',
        "getNumberAttributeInputCallbacks": 'numberAttributeInputCallback("n", "N", 7, false)',
        "getBooleanAttributeInputCallbacks": 'booleanAttributeInputCallback("b", "B", true, false)',
        "getHiddenValueCallbacks": 'hiddenValueCallback("h", "v")',
        "getTermsAndConditionsCallbacks": 'termsAndConditionsCallback("1", "t", "d")',
        "getValidatedPasswordCallbacks": 'validatedPasswordCallback("V", false, {}, false)',
        "getValidatedUsernameCallbacks": 'validatedUsernameCallback("U", {}, false)',
    }
    shows = ", ".join(f'{name}: see("{name}")' for name in built)
    source = "if (callbacks.isEmpty()) {" + "".join(f"callbacksBuilder.{b};" for b in built.values()) + "} else {" + f"""
        var see = function (name) {{ try {{ var v = callbacks[name](); return [JSON.stringify(v), JSON.stringify({{ v: v }}), typeof v.toJSON, String(v)]; }} catch (e) {{ return String(e); }} }};
        callbacksBuilder.hiddenValueCallback("state", JSON.stringify({{ {shows} }})); }}"""
    nid = fx.scripted("lists", source, ["true"])
    tr = fx.tree("lists", nid, {nid: (SD, "s", {"true": SUCCESS})})
    first = authenticate(tr)
    log("[first]", first[0], [(c["type"], c.get("input")) for c in first[1].get("callbacks", [])])
    body = json.loads(json.dumps(first[1]))
    for c in body.get("callbacks", []):
        if c["type"] in ("NameCallback", "PasswordCallback", "TextInputCallback", "ValidatedCreatePasswordCallback", "ValidatedCreateUsernameCallback"):
            c["input"][0]["value"] = "zz"
    r = authenticate(tr, body)
    for c in r[1].get("callbacks", []):
        for o in c["output"]:
            if o["name"] == "value":
                for name, seen in json.loads(o["value"]).items():
                    log(f"[{name}]", json.dumps(seen))
    log("[answered]", r[0])


try:
    for group in (answers, state, attributes, page, names, resume, inner, scripted, siblings, lists):
        if group.__name__ in want:
            group()
finally:
    report = fx.cleanup()
    bad = [line for line in report if "get-after=404" not in line]
    log(f"--- cleanup: {len(report)} objects, {len(bad)} not confirmed gone", *bad)
PY
