#!/usr/bin/env bash
# experiment-managed-exported-schema.sh
#
# Question: which declarations in a real exported managed schema change what a record write or read
# does, and which are display metadata? Covered: `["string","null"]` types, `nullable`, `viewable`,
# `userEditable`, `isProtected`, `isPersonal`, `scope: "private"`, `returnByDefault` and `isVirtual`
# on ordinary properties, `minLength`/`pattern`/`format`, `required: false` below the top level,
# relationships in reads and writes, and the explicit policies `alpha_user` declares.
#
# Method: two throwaway types (zzr6_schema, zzr6_target) added to config/managed from a raw read. A
# plain control property sits beside every flag. Each answer is taken over REST and, for reads, from
# script?_action=eval too. A defaulted sentinel must land, and a refused control must be refused,
# before anything counts. PARTS picks among reads, policies, updates, lengths, nested, edges, cancelled,
# shapes (which also creates and deletes one alpha_user) and extras. The types are removed on exit and the document compared with the original.

set -uo pipefail
export EXPERIMENT_PREFIX="${EXPERIMENT_PREFIX:-zzr6}"
# shellcheck disable=SC1091  # the prelude is checked on its own
. "$(dirname "${BASH_SOURCE[0]}")/experiment-journey-prelude.sh"

python3 - <<'PY' 2>&1 | "$REDACT" --redact
import copy, json, os, time, uuid
from concurrent.futures import ThreadPoolExecutor
from experiment_journey_lib import Fixture, SUCCESS, authenticate, call, hidden, log, token

SRC, TGT = "zzr6_schema", "zzr6_target"
API = "resource=1.0"
CONFIG = "/openidm/config/managed"
token()


def idm(method, path, body=None, headers=None):
    st, b, _ = call(method, "/openidm/" + path, body, api=API, headers=headers)
    return st, b


def ev(source):
    return idm("POST", "script?_action=eval", {"type": "text/javascript", "source": source})


def show(r):
    st, b = r
    if isinstance(b, dict):
        b = {k: v for k, v in b.items() if k != "_rev"}
        if b.get("detail") is not None and st >= 400:
            b = b["detail"].get("failedPolicyRequirements", b["detail"]) if isinstance(b["detail"], dict) else b["detail"]
    return f"{st} {json.dumps(b, sort_keys=True)[:900]}"


def rel(title, rbd, reverse=None, required_flag=True):
    idp = {"type": "string"}
    if required_flag:
        idp["required"] = False
    r = {"type": "relationship", "title": title, "reverseRelationship": reverse is not None, "validate": True,
         "resourceCollection": [{"path": f"managed/{TGT}", "label": "T",
                                 "query": {"fields": ["label"], "queryFilter": "true", "sortKeys": ["label"]}}],
         "properties": {"_ref": {"type": "string"},
                        "_refProperties": {"type": "object", "properties": {"_id": idp}}}}
    if reverse:
        r["reversePropertyName"] = reverse
    if rbd is not None:
        r["returnByDefault"] = rbd
    return r


def many(title, rbd):
    item = rel(title, None)
    return {"type": "array", "title": title, "returnByDefault": rbd, "items": item}


S = {"type": "string"}
props = {
    "zready": {"type": "boolean", "default": True},
    "plain": S,
    "nstr": {"type": ["string", "null"]},
    "nbool": {"type": ["boolean", "null"]},
    "nullableStr": {"type": "string", "nullable": True},
    "hidden": {"type": "string", "viewable": False, "userEditable": False, "isPersonal": True, "usageDescription": "x"},
    "prot": {"type": "string", "isProtected": True},
    "priv": {"type": "string", "scope": "private"},
    "rbdFalse": {"type": "string", "returnByDefault": False},
    "rbdTrue": {"type": "string", "returnByDefault": True},
    "arrFalse": {"type": "array", "items": S, "returnByDefault": False},
    "virt": {"type": "string", "isVirtual": True},
    "virtTrue": {"type": "string", "isVirtual": True, "returnByDefault": True},
    "virtFalse": {"type": "string", "isVirtual": True, "returnByDefault": False},
    "minLen": {"type": "string", "minLength": 3},
    "patt": {"type": "string", "pattern": "^a+$"},
    "fmt": {"type": "string", "format": "email"},
    "box": {"type": "object", "properties": {"a": {"type": "string", "required": False},
                                             "b": {"type": "string", "required": True}}},
    "strs": {"type": "array", "items": S},
    "pMin": {"type": "string", "policies": [{"policyId": "minimum-length", "params": {"minLength": 3}}]},
    "pMinStr": {"type": "string", "policies": [{"policyId": "minimum-length", "params": {"minLength": "3"}}]},
    "pMax": {"type": "string", "policies": [{"policyId": "maximum-length", "params": {"maxLength": 3}}]},
    "pNotEmpty": {"type": "string", "policies": [{"policyId": "not-empty", "params": {}}]},
    "pMail": {"type": "string", "policies": [{"policyId": "valid-email-address-format"}]},
    "pChars": {"type": "string", "policies": [{"policyId": "cannot-contain-characters", "params": {"forbiddenChars": ["/", "$"]}}]},
    "pTwo": {"type": "string", "policies": [{"policyId": "minimum-length", "params": {"minLength": 3}},
                                            {"policyId": "cannot-contain-characters", "params": {"forbiddenChars": ["/"]}}]},
    "pUser": {"type": "string", "policies": [{"policyId": "valid-username"}]},
    "enumStr": {"type": "string", "enum": ["new", "done"]},
    "enumArr": {"type": "array", "items": {"type": "string", "enum": ["new", "done"]}},
    "pattWord": {"type": "string", "pattern": "b"},
    "both": {"type": "string", "minLength": 2, "pattern": "^a", "policies": [{"policyId": "minimum-length", "params": {"minLength": 3}}]},
    "minZero": {"type": "string", "minLength": 0, "pattern": ""},
    "req": S,
    "reqMin": {"type": "string", "minLength": 2},
    "defMin": {"type": "string", "default": "abc", "minLength": 2},
    "oneF": rel("one false", False),
    "oneT": rel("one true", True),
    "oneU": rel("one unset", None),
    "manyF": many("many false", False),
    "manyT": many("many true", True),
    "enc": {"type": "string", "encryption": {"purpose": "idm.password.encryption"}},
    "calc": {"type": "array", "items": S, "isVirtual": True, "returnByDefault": True,
             "queryConfig": {"referencedRelationshipFields": ["oneF"], "referencedObjectFields": ["label"], "flattenProperties": True}},
}
types = [
    {"name": TGT, "schema": {"type": "object", "title": TGT, "properties": {"label": S, "zready": {"type": "boolean", "default": True}},
                             "required": [], "order": ["label", "zready"]}},
    {"name": SRC, "iconClass": "fa", "type": "Managed Object",
     "schema": {"$schema": "http://forgerock.org/json-schema#", "id": f"urn:jsonschema:{SRC}", "icon": "fa-x", "mat-icon": "x",
                "type": "object", "title": SRC, "properties": props, "required": [], "order": list(props)}},
]
# A type with a required list, for the third part.
REQ = "zzr6_required"
types.append({"name": REQ, "schema": {"type": "object", "title": REQ, "properties": {
    "zready": {"type": "boolean", "default": True}, "req": S, "reqMin": {"type": "string", "minLength": 2},
    "reqNum": {"type": "number"}, "other": S}, "required": ["req"], "order": ["zready", "req", "reqMin", "reqNum", "other"]}})
# Required beside a default, and required beside length policies.
BOTH = "zzr6_reqdefault"
types.append({"name": BOTH, "schema": {"type": "object", "title": BOTH, "properties": {
    "zready": {"type": "boolean", "default": True}, "reqDef": {"type": "boolean", "default": False}, "bare": S,
    "reqLen": {"type": "string", "minLength": 1, "policies": [{"policyId": "minimum-length", "params": {"minLength": 1}},
                                                              {"policyId": "maximum-length", "params": {"maxLength": 9}}]},
    "reqMail": {"type": "string", "policies": [{"policyId": "valid-email-address-format"}, {"policyId": "not-empty"}]}},
    "required": ["reqDef", "reqLen", "reqMail"], "order": ["zready", "reqDef", "bare", "reqLen", "reqMail"]}})

# Which nulls and empty strings the length policies refuse: by schema.required, by the schema's minLength, or by an earlier REQUIRED.
LEN = "zzr6_lengths"
pol = lambda *ids: [{"policyId": i, "params": {"minimum-length": {"minLength": 1}, "maximum-length": {"maxLength": 9},
                                                "cannot-contain-characters": {"forbiddenChars": ["/"]}}.get(i, {})} for i in ids]
lengths = {
    "optMax": {"type": "string", "policies": pol("maximum-length")},
    "optMin": {"type": "string", "policies": pol("minimum-length")},
    "optSchema": {"type": "string", "minLength": 1, "policies": pol("minimum-length", "maximum-length")},
    "optEmptyFirst": {"type": "string", "policies": pol("not-empty", "minimum-length", "maximum-length")},
    "reqMax": {"type": "string", "policies": pol("maximum-length")},
    "reqMin": {"type": "string", "policies": pol("minimum-length")},
    "reqMaxEmpty": {"type": "string", "policies": pol("maximum-length", "not-empty")},
    "reqChars": {"type": "string", "policies": pol("cannot-contain-characters", "valid-username", "valid-email-address-format")},
    "reqUnion": {"type": ["string", "null"], "policies": pol("minimum-length", "maximum-length")},
    "reqNum": {"type": "number", "policies": pol("minimum-length", "maximum-length")},
}
types.append({"name": LEN, "schema": {"type": "object", "title": LEN, "properties": {"zready": {"type": "boolean", "default": True}, **lengths},
                                      "required": [n for n in lengths if n.startswith("req")], "order": ["zready", *lengths]}})

# Declarations below the top level, each with a value that would fail it at the top.
NEST = "zzr6_nested"
obj = lambda p, **more: {"type": "object", "properties": {"p": p, "q": S}, **more}
arr = lambda items: {"type": "array", "items": items}
rules = {"min": {"type": "string", "minLength": 3}, "pat": {"type": "string", "pattern": "^b"}, "enum": {"type": "string", "enum": ["b"]},
         "pol": {"type": "string", "policies": pol("cannot-contain-characters", "not-empty") + [{"policyId": "minimum-length", "params": {"minLength": 3}}]},
         "priv": {"type": "string", "scope": "private"}, "virt": {"type": "string", "isVirtual": True}}
nested = {**{f"o_{k}": obj(v) for k, v in rules.items()}, **{f"a_{k}": arr(v) for k, v in rules.items()}, **{f"i_{k}": arr(obj(v)) for k, v in rules.items()},
          "o_req": obj(S, required=["p"]), "i_req": arr(obj(S, required=["p"])), "o_reqtrue": obj({"type": "string", "required": True}),
          "o_def": obj({"type": "string", "default": "d"}), "i_def": arr(obj({"type": "string", "default": "d"}))}
bad = {"min": "a", "pat": "a", "enum": "a", "pol": "/", "priv": "a", "virt": "a"}
edges = {"nullDef": {"type": "string", "default": None}, "nullArr": {"type": "array", "items": S, "default": None}, "nullFlag": {"type": "boolean", "default": None},
         "noEnum": {"type": "string", "enum": []}}
types.append({"name": NEST, "schema": {"type": "object", "title": NEST, "properties": {"zready": {"type": "boolean", "default": True}, "plain": S, **nested, **edges},
                                       "required": [], "order": ["zready", "plain", *nested, *edges]}})
# `alpha_user` declares both of these computed shapes; the rest are policies on values that are not strings.
SHAPE = "zzr6_shapes"
calc = lambda **query: {"type": "array", "items": S, "isVirtual": True, "returnByDefault": True, "queryConfig": query}
NE = pol("not-empty")
shapes = {
    "roles": calc(referencedRelationshipFields=["oneF"]),
    "assign": calc(referencedRelationshipFields=["oneF", "oneT"], referencedObjectFields=["*"]),
    "oneF": rel("one false", False), "oneT": rel("one true", True),
    "numMin": {"type": "number", "policies": pol("minimum-length")}, "numMax": {"type": "number", "policies": [{"policyId": "maximum-length", "params": {"maxLength": 1}}]},
    "numNe": {"type": "number", "policies": NE}, "boolNe": {"type": "boolean", "policies": NE}, "objNe": {"type": "object", "properties": {"p": S}, "policies": NE},
    "arrNe": {"type": "array", "items": S, "policies": NE}, "arrMin": {"type": "array", "items": S, "policies": pol("minimum-length")},
    "arrNullNe": {"type": "array", "items": S, "default": None, "policies": NE},
    "list": {"type": "array", "items": S}, "deep": {"type": "object", "properties": {"p": S, "q": {"type": "object", "properties": {"r": S}}}}, "str": S,
}
types.append({"name": SHAPE, "schema": {"type": "object", "title": SHAPE, "properties": {"zready": {"type": "boolean", "default": True}, **shapes},
                                        "required": [], "order": ["zready", *shapes]}})
# A required array whose default is null, alone and with not-empty.
REQARR = "zzr6_reqarray"
types.append({"name": REQARR, "schema": {"type": "object", "title": REQARR, "properties": {"zready": {"type": "boolean", "default": True},
    "bare": {"type": "array", "items": S, "default": None}, "ne": {"type": "array", "items": S, "default": None, "policies": NE}},
    "required": ["bare", "ne"], "order": ["zready", "bare", "ne"]}})
# What `shapes` left out: a long array under maximum-length, an empty array as the default, text policies on a number, more computed shapes.
EXTRA = "zzr6_extras"
extras = {
    "oneF": rel("one false", False),
    "calcFlat": calc(referencedRelationshipFields=["oneF"], flattenProperties=True), "calcNoFlat": calc(referencedRelationshipFields=["oneF"], referencedObjectFields=["label"], flattenProperties=False),
    "calcNowhere": calc(referencedRelationshipFields=["nowhere"]),
    "arrMax": {"type": "array", "items": S, "policies": [{"policyId": "maximum-length", "params": {"maxLength": 1}}]},
    "arrEmptyNe": {"type": "array", "items": S, "default": [], "policies": NE},
    "numText": {"type": "number", "policies": pol("cannot-contain-characters", "valid-email-address-format", "valid-username")},
    "count": {"type": "number"}, "str": S, "items": {"type": "array", "items": {"type": "object", "properties": {"w": S}}}, "list": {"type": "array", "items": S},
}
types.append({"name": EXTRA, "schema": {"type": "object", "title": EXTRA, "properties": {"zready": {"type": "boolean", "default": True}, **extras},
                                        "required": [], "order": ["zready", *extras]}})
MINE = (SRC, TGT, REQ, BOTH, LEN, NEST, SHAPE, REQARR, EXTRA)


def config():
    st, b = idm("GET", "config/managed")
    if st != 200:
        raise SystemExit(f"config read {st}")
    return b


original = config()
if any(o["name"] in MINE for o in original["objects"]):
    raise SystemExit("a probe type already exists; not overwriting it")


def put_config(doc):
    for wait in (0, 3, 8):
        time.sleep(wait)
        st, b = idm("PUT", "config/managed", doc)
        if st == 200:
            return st
    log(f"config PUT {st} {json.dumps(b)[:500]}")
    return st


made = []


def create(typ, rid, body, headers=None):
    r = idm("PUT", f"managed/{typ}/{rid}", body, {"If-None-Match": "*", **(headers or {})})
    if r[0] == 201:
        made.append((typ, rid))
    return r


def install():
    doc = copy.deepcopy(original)
    doc["objects"] += types
    log(f"install {put_config(doc)}")
    stored = next(o for o in config()["objects"] if o["name"] == SRC)
    log("the type stored verbatim, root keys included:", stored == next(t for t in types if t["name"] == SRC))
    for i in range(40):
        a = create(SRC, f"warm{i}", {"plain": "w"})
        b = create(SRC, f"cold{i}", {"plain": 5})
        t = create(TGT, f"warm{i}", {"label": "w"})
        if a[0] == 201 and a[1].get("zready") is True and b[0] == 403 and t[0] == 201 and t[1].get("zready") is True:
            break
        time.sleep(2)
    else:
        log("policy never became live", show(a), show(b), show(t))
        return False
    log(f"ready after {i + 1} tries")
    create(TGT, "t1", {"label": "one"})
    create(TGT, "t2", {"label": "two"})
    return True


def main():

    ref = lambda t: {"_ref": f"managed/{TGT}/{t}", "_refProperties": {}}
    full = {"plain": "p", "nstr": "n", "nbool": True, "nullableStr": "x", "hidden": "h", "prot": "pr", "priv": "pv",
            "rbdFalse": "f", "rbdTrue": "t", "arrFalse": ["a"], "virt": "v", "virtTrue": "vt", "virtFalse": "vf"}
    log("create full:", show(create(SRC, "full", full)))
    rels = {"plain": "r", "oneF": ref("t1"), "oneT": ref("t1"), "oneU": ref("t1"),
            "manyF": [ref("t1"), ref("t2")], "manyT": [ref("t1")]}
    log("create rels:", show(create(SRC, "rels", rels)))
    log("create bare:", show(create(SRC, "bare", {})))

    p = f"managed/{SRC}"
    reads = {}
    for rid in ("full", "rels", "bare"):
        reads[f"GET {rid}"] = lambda rid=rid: idm("GET", f"{p}/{rid}")
        reads[f"GET {rid} _fields=*"] = lambda rid=rid: idm("GET", f"{p}/{rid}?_fields=*")
        reads[f"QUERY {rid}"] = lambda rid=rid: idm("GET", f"{p}?_queryFilter=_id+eq+%22{rid}%22")
        reads[f"SCRIPT read {rid}"] = lambda rid=rid: ev(f"openidm.read('{p}/{rid}')")
        reads[f"SCRIPT query {rid}"] = lambda rid=rid: ev(f"openidm.query('{p}', {{_queryFilter: '_id eq \"{rid}\"'}}).result[0]")
    reads["GET full selected"] = lambda: idm("GET", f"{p}/full?_fields=priv,rbdFalse,virt,virtFalse,arrFalse,hidden,prot")
    reads["SCRIPT full selected"] = lambda: ev(f"openidm.read('{p}/full', null, ['priv','rbdFalse','virt','virtFalse','arrFalse'])")
    reads["GET rels oneF,manyF"] = lambda: idm("GET", f"{p}/rels?_fields=oneF,manyF,oneU")
    reads["GET bare oneF,manyF"] = lambda: idm("GET", f"{p}/bare?_fields=oneF,manyF,oneU,oneT,manyT,rbdFalse,plain")
    reads["GET rels oneF/label"] = lambda: idm("GET", f"{p}/rels?_fields=oneF/label,manyF/label")
    reads["GET bare oneF/label"] = lambda: idm("GET", f"{p}/bare?_fields=oneF/label,manyF/label")
    reads["GET bare oneF/*"] = lambda: idm("GET", f"{p}/bare?_fields=oneF/*,manyF/*,oneF/_ref")
    reads["GET bare *_ref"] = lambda: idm("GET", f"{p}/bare?_fields=*_ref")
    reads["GET bare unset and undeclared"] = lambda: idm("GET", f"{p}/bare?_fields=plain,strs,box/a,nope,virt")
    reads["SCRIPT bare unset and undeclared"] = lambda: ev(f"openidm.read('{p}/bare', null, ['plain','strs','box/a','nope','virt','priv'])")
    reads["QUERY bare unset"] = lambda: idm("GET", f"{p}?_queryFilter=_id+eq+%22bare%22&_fields=plain,strs,oneF,manyF")
    reads["filter oneF"] = lambda: idm("GET", f"{p}?_queryFilter=oneF+pr&_fields=_id")
    reads["sort priv"] = lambda: idm("GET", f"{p}?_queryFilter=true&_fields=_id&_sortKeys=priv&_pageSize=1")
    reads["GET rels *_ref"] = lambda: idm("GET", f"{p}/rels?_fields=*_ref")
    reads["filter virt"] = lambda: idm("GET", f"{p}?_queryFilter=virt+eq+%22v%22&_fields=_id")
    reads["filter priv"] = lambda: idm("GET", f"{p}?_queryFilter=priv+eq+%22pv%22&_fields=_id")
    reads["filter rbdFalse"] = lambda: idm("GET", f"{p}?_queryFilter=rbdFalse+eq+%22f%22&_fields=_id")

    writes = {
        "nstr null": {"nstr": None}, "nbool null": {"nbool": None}, "nullableStr null": {"nullableStr": None}, "plain null": {"plain": None},
        "nstr 5": {"nstr": 5}, "nbool 'x'": {"nbool": "x"},
        "minLen short": {"minLen": "ab"}, "patt miss": {"patt": "bbb"}, "fmt miss": {"fmt": "nope"},
        "box missing b": {"box": {"a": "1"}}, "strs [2]": {"strs": [2]},
        "pMin short": {"pMin": "ab"}, "pMin ok": {"pMin": "abc"}, "pMin null": {"pMin": None}, "pMin empty": {"pMin": ""},
        "pMinStr short": {"pMinStr": "ab"}, "pMinStr ok": {"pMinStr": "abc"},
        "pMax long": {"pMax": "abcd"}, "pMax ok": {"pMax": "abc"}, "pMax null": {"pMax": None},
        "pNotEmpty empty": {"pNotEmpty": ""}, "pNotEmpty space": {"pNotEmpty": " "}, "pNotEmpty null": {"pNotEmpty": None},
        "pMail bad": {"pMail": "nope"}, "pMail ok": {"pMail": "a@example.com"}, "pMail empty": {"pMail": ""}, "pMail null": {"pMail": None},
        "pMail plus": {"pMail": "a+b@example.com"}, "pMail nodot": {"pMail": "a@b"}, "pMail space": {"pMail": "a b@example.com"},
        "pChars bad": {"pChars": "a/b$"}, "pChars ok": {"pChars": "ab"}, "pChars null": {"pChars": None}, "pChars empty": {"pChars": ""},
        "pTwo both": {"pTwo": "/"}, "two props": {"pMin": "a", "pMax": "abcdef"}, "pMin 5": {"pMin": 5},
        "oneF null": {"oneF": None}, "manyF empty": {"manyF": []}, "manyF null": {"manyF": None},
        "oneF string": {"oneF": "x"}, "oneF missing target": {"oneF": ref("absent")}, "oneF no refProperties": {"oneF": {"_ref": f"managed/{TGT}/t1"}},
    }
    work = dict(reads)
    for i, (name, body) in enumerate(writes.items()):
        work[f"create {name}"] = lambda i=i, body=body: create(SRC, f"w{i}", body)
    with ThreadPoolExecutor(3) as ex:
        for name, r in zip(work, ex.map(lambda k: work[k](), work)):
            log(f"[{name}] {show(r)}")

    # PATCH, in order, on one record.
    for name, ops in {
        "prot replace": [{"operation": "replace", "field": "/prot", "value": "new"}],
        "virt replace": [{"operation": "replace", "field": "/virt", "value": "v2"}],
        "nstr remove": [{"operation": "remove", "field": "/nstr"}],
        "pMin short": [{"operation": "add", "field": "/pMin", "value": "a"}],
        "plain only": [{"operation": "replace", "field": "/plain", "value": "p2"}],
    }.items():
        log(f"[PATCH {name}] {show(idm('PATCH', p + '/full', ops))}")
    log("[GET full after]", show(idm("GET", p + "/full?_fields=*,rbdFalse,arrFalse,virtFalse,priv")))
    log("[PUT full plain only]", show(idm("PUT", p + "/full", {"plain": "p3"}, {"If-Match": "*"})))
    log("[GET full after PUT]", show(ev(f"openidm.read('{p}/full', null, ['*','virt','virtFalse','rbdFalse'])")))
    log("[SCRIPT PUT full]", show(ev(f"openidm.update('{p}/full', null, {{plain: 'p4'}})")))
    log("[SCRIPT full after]", show(ev(f"openidm.read('{p}/full', null, ['*','virt','virtFalse'])")))
    log("[SCRIPT create]", show(ev(f"openidm.create('{p}', 'sc', {{priv: 'pv', virt: 'v', virtTrue: 'vt', plain: 'p'}})")))
    log("[SCRIPT patch]", show(ev(f"openidm.patch('{p}/sc', null, [{{operation: 'replace', field: '/plain', value: 'q'}}])")))
    log("[PATCH no change]", show(idm("PATCH", p + "/sc", [{"operation": "replace", "field": "/plain", "value": "q"}])))
    log("[DELETE sc]", show(idm("DELETE", p + "/sc")))
    log("[PUT rels plain only]", show(idm("PUT", p + "/rels", {"plain": "p3"}, {"If-Match": "*"})))
    log("[GET rels after PUT]", show(idm("GET", p + "/rels?_fields=plain,oneF,oneT,manyF,manyT")))


def second():
    """Policies in combination, the email rule, alpha_user's own policies, and a journey's view."""
    mails = ["a@example.com", "a.b@example.com", "a..b@example.com", ".a@example.com", "a.@example.com", "a@example.c",
             "a@example.co1", "a@exam_ple.com", "a@-example.com", "a@example..com", "a@1.2.3.4", "a@[1.2.3.4]", "a'b@example.com",
             "a%b@example.com", "a&b@example.com", "a#b@example.com", "a@b@example.com", "\"a b\"@example.com", "a@example.com ", " a@example.com",
             "A@EXAMPLE.COM", "a@xn--example.com", "\u00e9@example.com", "a@\u00e9xample.com", "a_b-c@example-x.com", "a/b@example.com",
             "a@example.museumlong", "x" * 70 + "@example.com"]
    more = {f"mail {m[:40]}": {"pMail": m} for m in mails}
    more |= {
        "pUser ok": {"pUser": "u1"}, "pUser empty": {"pUser": ""}, "pUser null": {"pUser": None},
        "enumStr bad": {"enumStr": "zz"}, "enumStr null": {"enumStr": None}, "enumStr ok": {"enumStr": "new"}, "enumStr 5": {"enumStr": 5},
        "enumArr bad": {"enumArr": ["new", "zz"]}, "enumArr ok": {"enumArr": ["new"]}, "enumArr empty": {"enumArr": []},
        "pattWord inner": {"pattWord": "abc"}, "patt null": {"patt": None}, "patt empty": {"patt": ""}, "minLen null": {"minLen": None}, "minLen empty": {"minLen": ""},
        "both short": {"both": "z"}, "both mid": {"both": "ab"}, "minZero empty": {"minZero": ""}, "minZero x": {"minZero": "x"},
        "order reversed": {"pMax": "abcdef", "enumStr": "zz", "pMin": "a", "plain": 5, "nstr": 5},
    }
    with ThreadPoolExecutor(3) as ex:
        for name, r in zip(more, ex.map(lambda i: create(SRC, f"m{i}", list(more.values())[i]), range(len(more)))):
            log(f"[create {name}] {show(r)}")

    fx = Fixture("schema")
    ref = lambda t: {"_ref": f"managed/{TGT}/{t}", "_refProperties": {}}
    create(SRC, "j", {"plain": "p", "priv": "pv", "virt": "v", "virtTrue": "vt", "oneF": ref("t1"), "oneT": ref("t1")})
    try:
        people = {"ok": {}, "dup": {}, "dupCase": {"upper": True}, "phone": {"telephoneNumber": "12"}, "badPhone": {"telephoneNumber": "0212345678"},
                  "goodPhone": {"telephoneNumber": "+61412345678"}, "noMail": {"mail": None}, "emptySn": {"sn": ""}, "slash": {"slash": True},
                  "emptyName": {"userName": ""}}
        name = fx.name("u")
        import uuid
        for tag, extra in people.items():
            body = {"userName": name if tag in ("ok", "dup", "dupCase") else fx.name(tag), "givenName": "Z", "sn": "Z", "mail": "zz@example.com"}
            if extra.pop("upper", False):
                body["userName"] = body["userName"].upper()
            if extra.pop("slash", False):
                body["userName"] = "zz/" + body["userName"]
            body |= extra
            if "mail" in extra and extra["mail"] is None:
                del body["mail"]
                del body["sn"]
                body["userName"] = ""
            uid = str(uuid.uuid4())
            path = f"managed/alpha_user/{uid}"
            r = idm("PUT", path, body, {"If-None-Match": "*"})
            if r[0] == 201:
                fx.created.append(("user", "/openidm/" + path))
                log(f"[user {tag}] 201 keys={sorted(k for k, v in r[1].items() if v is not None)} cn={r[1].get('cn', '<absent>')!r}")
                if tag == "ok":
                    first = path
            else:
                log(f"[user {tag}] {show(r)}")
        log("[user REST _fields]", show(idm("GET", first + "?_fields=cn,effectiveRoles,effectiveAssignments,memberOfOrgIDs,manager,reports,roles,aliasList,lastSync")))
        log("[user script default]", show(ev(f"var u=openidm.read('{first}'); ({{cn:typeof u.cn, cnv:String(u.cn).length, keys:Object.keys(u).filter(function(k){{return u[k]!==null}}).sort()}})")))
        node = fx.scripted("read", """
          var p = "managed/zzr6_schema/j", u = "%s", r = {};
          function t(k, f) { try { r[k] = f(); } catch (e) { r[k] = "ERR " + e.message; } }
          function s(o) { return JSON.parse(JSON.stringify(o)); }
          t("read", function () { return s(openidm.read(p)); });
          t("star", function () { return s(openidm.read(p, null, ["*"])); });
          t("fields", function () { return s(openidm.read(p, null, ["priv", "virt", "oneF"])); });
          t("query", function () { return s(openidm.query("managed/zzr6_schema", {_queryFilter: '_id eq "j"'}).result[0]); });
          t("filterPriv", function () { return openidm.query("managed/zzr6_schema", {_queryFilter: 'priv eq "pv"'}).result.length; });
          t("userCn", function () { var x = openidm.read(u); return ["cn" in x, "lastSync" in x, "effectiveRoles" in x, "manager" in x, "roles" in x]; });
          t("userCnField", function () { return s(openidm.read(u, null, ["cn", "manager", "roles", "effectiveRoles"])); });
          t("patchPriv", function () { return s(openidm.patch(p, null, [{operation: "replace", field: "/priv", value: "new"}])); });
          t("updateNoVirt", function () { return s(openidm.update(p, null, {plain: "after"})); });
          t("afterUpdate", function () { return s(openidm.read(p, null, ["plain", "virt", "virtTrue", "priv", "oneF", "zready"])); });
          callbacksBuilder.hiddenValueCallback("r", JSON.stringify(r));
        """ % first, ["true"])
        tree = fx.tree("read", node, {node: ("ScriptedDecisionNode", "read", {"true": SUCCESS})})
        for _ in range(4):
            st, b, _ = authenticate(tree)
            if st == 200:
                break
            time.sleep(2)
        try:
            for k, v in json.loads(hidden(b, "r")).items():
                log(f"[JOURNEY {k}] {json.dumps(v, sort_keys=True)[:900]}")
        except (TypeError, ValueError):
            log("[JOURNEY]", st, json.dumps(b)[:600])
        log("[GET after journey update]", show(ev("openidm.read('managed/zzr6_schema/j', null, ['plain','virt','virtTrue','priv','oneF','zready'])")))
    finally:
        for line in fx.cleanup():
            if "get-after=404" not in line:
                log("LEFT", line)


def third():
    """Updates against policy, private properties from an IDM script, and a user without a password."""
    import uuid
    p, q = f"managed/{SRC}", f"managed/{REQ}"
    base = {"plain": "p", "priv": "pv", "nstr": "n", "minLen": "abcd", "enumStr": "new", "patt": "aa", "strs": ["a"]}
    for rid in ("u1", "u2"):
        create(SRC, rid, base)
    for rid in ("r1", "r2"):
        log(f"[required create {rid}]", show(create(REQ, rid, {"req": "x", "other": "o"})))
    for name, body in {"empty": {"req": ""}, "null": {"req": None}, "absent": {}, "num null": {"req": "x", "reqNum": None}}.items():
        log(f"[required create {name}]", show(create(REQ, "c" + name.replace(" ", ""), body)))
    puts = {"plain 5": {"plain": 5}, "plain null": {"plain": None}, "minLen short": {"minLen": "ab"}, "minLen null": {"minLen": None},
            "enum bad": {"enumStr": "zz"}, "patt miss": {"patt": "b"}, "two": {"plain": 5, "minLen": "ab"}, "defMin null": {"defMin": None}, "zready null": {"zready": None}}
    for name, body in puts.items():
        log(f"[PUT {name}]", show(idm("PUT", f"{p}/u1", body, {"If-Match": "*"})))
    for name, (field, value) in {"plain 5": ("plain", 5), "minLen empty": ("minLen", ""), "enum bad": ("enumStr", "zz"), "patt miss": ("patt", "b"),
                                 "nstr 5": ("nstr", 5), "strs": ("strs", "x")}.items():
        log(f"[PATCH {name}]", show(idm("PATCH", f"{p}/u2", [{"operation": "replace", "field": "/" + field, "value": value}])))
    log("[PATCH remove minLen]", show(idm("PATCH", f"{p}/u2", [{"operation": "remove", "field": "/minLen"}])))
    for name, body in {"req null": {"req": None}, "req empty": {"req": ""}, "omitted": {"other": "z"}}.items():
        log(f"[required PUT {name}]", show(idm("PUT", f"{q}/r1", body, {"If-Match": "*"})))
    log("[required PATCH remove]", show(idm("PATCH", f"{q}/r2", [{"operation": "remove", "field": "/req"}])))
    log("[required PATCH empty]", show(idm("PATCH", f"{q}/r2", [{"operation": "replace", "field": "/req", "value": ""}])))
    log("[required PATCH other]", show(idm("PATCH", f"{q}/r1", [{"operation": "replace", "field": "/other", "value": "after"}])))
    b, full = f"managed/{BOTH}", {"reqDef": True, "bare": "b", "reqLen": "len", "reqMail": "a@example.com"}
    without = lambda *names: {k: v for k, v in full.items() if k not in names}
    create(BOTH, "b1", full)
    for name, body in {"absent len": without("reqLen"), "absent mail": without("reqMail"), "empty mail": {**full, "reqMail": ""}, "empty len": {**full, "reqLen": ""},
                       "null mail": {**full, "reqMail": None}, "null len": {**full, "reqLen": None}, "number len": {**full, "reqLen": 5}, "absent def": without("reqDef")}.items():
        log(f"[both create {name}]", show(create(BOTH, "c" + name.replace(" ", ""), body)))
    for name, body in {"same": full, "absent def": without("reqDef"), "absent bare": without("bare"), "absent len": without("reqLen"), "absent mail": without("reqMail"),
                       "absent two": without("reqLen", "reqMail"), "null mail": {**full, "reqMail": None}}.items():
        log(f"[both PUT {name}]", show(idm("PUT", f"{b}/b1", body, {"If-Match": "*"})))
    idm("PUT", f"{b}/b1", {**full, "zready": True}, {"If-Match": "*"})
    for f in ("zready", "reqDef", "reqLen", "reqMail", "bare"):
        log(f"[both PATCH remove {f}]", show(idm("PATCH", f"{b}/b1", [{"operation": "remove", "field": "/" + f}])))
    log("[both PATCH ops mail then len]", show(idm("PATCH", f"{b}/b1", [{"operation": "replace", "field": "/reqMail", "value": "x"}, {"operation": "replace", "field": "/reqLen", "value": "0123456789"}])))
    log("[both PATCH ops len then mail]", show(idm("PATCH", f"{b}/b1", [{"operation": "replace", "field": "/reqLen", "value": "0123456789"}, {"operation": "replace", "field": "/reqMail", "value": "x"}])))
    # Private and virtual properties from an IDM script.
    create(SRC, "s1", {**base, "virt": "v"})
    log("[SCRIPT filter priv]", show(ev(f"openidm.query('{p}', {{_queryFilter: 'priv eq \"pv\"'}}, ['_id', 'priv']).result")))
    log("[SCRIPT update without priv]", show(ev(f"openidm.update('{p}/s1', null, {{plain: 'z'}})")))
    log("[SCRIPT after]", show(ev(f"openidm.read('{p}/s1', null, ['*', 'priv', 'virt'])")))
    # What a filter sees of a cleared, an empty and an unset property on a generic type.
    create(SRC, "f1", {"plain": None, "strs": []})
    for f in ("plain pr", "strs pr", "minLen pr", "!(plain pr)"):
        log(f"[filter f1 {f}]", show(idm("GET", f"{p}?_queryFilter=" + ("_id eq \"f1\" and " + f).replace(" ", "+").replace('"', "%22") + "&_fields=_id")))
    fx = Fixture("schema3")
    try:
        ids = {}
        for tag, extra in {"nopw": {}, "pw": {"password": "Zz-" + uuid.uuid4().hex + "-9A"}, "other": {}}.items():
            uid = str(uuid.uuid4())
            path = f"managed/alpha_user/{uid}"
            r = idm("PUT", path, {"userName": fx.name(tag), "givenName": "Z", "sn": "Z", "mail": "zz@example.com", **extra}, {"If-None-Match": "*"})
            if r[0] != 201:
                log("user", tag, show(r))
                return
            fx.created.append(("user", "/openidm/" + path))
            ids[tag] = path
            log(f"[user {tag}] create response has password: {'password' in r[1]}, cn: {'cn' in r[1]}")
        for tag, path in ids.items():
            log(f"[user {tag} script]", show(ev(f"var a=openidm.read('{path}'), b=openidm.read('{path}', null, ['password','cn','lastSync']);"
                                              "({has: 'password' in a, type: a.password === null ? 'null' : typeof a.password, named: Object.keys(b).sort(), namedType: b.password === null ? 'null' : typeof b.password,"
                                              " cn: b.cn === null ? 'null' : typeof b.cn, nulls: Object.keys(a).filter(function (k) { return a[k] === null; }).length, cnDefault: 'cn' in a, manager: 'manager' in a, roles: 'roles' in a})")))
        for tag in ("other",):
            path = ids[tag]
            log("[user PATCH own userName]", idm("PATCH", path, [{"operation": "replace", "field": "/userName", "value": fx.name(tag)}])[0])
            log("[user PATCH own userName, case]", idm("PATCH", path, [{"operation": "replace", "field": "/userName", "value": fx.name(tag).upper()}])[0])
            log("[user PATCH taken userName]", show(idm("PATCH", path, [{"operation": "replace", "field": "/userName", "value": fx.name("pw")}])))
            log("[user PATCH sn empty]", show(idm("PATCH", path, [{"operation": "replace", "field": "/sn", "value": ""}])))
            log("[user PATCH sn remove]", show(idm("PATCH", path, [{"operation": "remove", "field": "/sn"}])))
            log("[user PATCH mail bad]", show(idm("PATCH", path, [{"operation": "replace", "field": "/mail", "value": "nope"}])))
            log("[user PATCH mail and sn bad]", show(idm("PATCH", path, [{"operation": "replace", "field": "/sn", "value": ""}, {"operation": "replace", "field": "/mail", "value": "nope"}])))
        # A PUT over REST and one from a script, neither naming the password.
        me = idm("GET", ids["pw"])[1]
        body = {k: me[k] for k in ("userName", "givenName", "sn", "mail")}
        log("[user REST PUT without password]", idm("PUT", ids["pw"], {**body, "sn": "Y"}, {"If-Match": "*"})[0])
        log("[then password is]", show(ev(f"typeof openidm.read('{ids['pw']}').password")))
        log("[user script update without password]", ev(f"openidm.update('{ids['pw']}', null, {json.dumps({**body, 'sn': 'X'})})")[0])
        log("[then password is]", show(ev(f"var u = openidm.read('{ids['pw']}'); u.password === null ? 'null' : typeof u.password")))
    finally:
        for line in fx.cleanup():
            if "get-after=404" not in line:
                log("LEFT", line)


def fourth():
    """The length policies on null and "", on a create, a PUT and a PATCH."""
    good = {n: 5 if n == "reqNum" else "a@example.com"[:9] if n != "reqChars" else "a@example.com" for n in lengths}
    log("[lengths good]", show(create(LEN, "l1", good)))
    log("[lengths second]", show(create(LEN, "l2", {**good, "reqChars": "b@example.com"})))
    # valid-username on a type of our own: another record's value, the same in capitals, and the record's own.
    log("[username taken]", show(create(LEN, "u1", good)))
    log("[username taken, case]", show(create(LEN, "u2", {**good, "reqChars": "A@EXAMPLE.COM"})))
    log("[username taken PATCH]", show(idm("PATCH", f"managed/{LEN}/l2", [{"operation": "replace", "field": "/reqChars", "value": "a@example.com"}])))
    log("[username own PATCH]", idm("PATCH", f"managed/{LEN}/l2", [{"operation": "replace", "field": "/reqChars", "value": "B@example.com"}])[0])
    for n in lengths:
        for tag, value in (("null", None), ("empty", "")):
            log(f"[lengths create {n} {tag}]", show(create(LEN, f"c{n}{tag}", {**good, "reqChars": f"{n}{tag}@example.com", n: value})))
            log(f"[lengths PUT {n} {tag}]", show(idm("PUT", f"managed/{LEN}/l1", {**good, n: value}, {"If-Match": "*"})))
        log(f"[lengths PATCH {n} empty]", show(idm("PATCH", f"managed/{LEN}/l2", [{"operation": "replace", "field": "/" + n, "value": ""}])))


def fifth():
    """What a schema below the top level does to a write and a read, and the null edges of a PATCH and a PUT."""
    value = {**{f"o_{k}": {"p": v} for k, v in bad.items()}, **{f"a_{k}": [v] for k, v in bad.items()}, **{f"i_{k}": [{"p": v}] for k, v in bad.items()},
             "o_req": {}, "i_req": [{}], "o_reqtrue": {}, "o_def": {}, "i_def": [{}]}
    p = f"managed/{NEST}"
    log("[nested base]", show(create(NEST, "n0", {"plain": "a"})))
    for n, v in value.items():
        log(f"[nested {n}] create", show(create(NEST, n, {n: v})))
        log(f"    REST {json.dumps(idm('GET', f'{p}/{n}')[1].get(n, 'ABSENT'))} script {json.dumps(ev(f'openidm.read({chr(39)}{p}/{n}{chr(39)})[{chr(39)}{n}{chr(39)}]'))}")
        log("    PATCH", show(idm("PATCH", f"{p}/n0", [{"operation": "add", "field": "/" + n, "value": v}]))[:300])
    for n in ("o_min", "o_pol", "o_enum", "o_pat"):
        log(f"[nested PATCH /{n}/p]", show(idm("PATCH", f"{p}/n0", [{"operation": "replace", "field": f"/{n}/p", "value": ""}]))[:200])
        log(f"[nested null {n}]", show(create(NEST, n + "-null", {n: {"p": None}}))[:200])
    log("[empty enum] create", show(create(NEST, "e1", {"noEnum": "x"})), "| omitted:", idm("GET", f"{p}/n0")[0])
    for field in ("plain", "nullDef", "nullArr", "zready", "o_min", "a_min"):
        log(f"[PATCH add null {field}]", show(idm("PATCH", f"{p}/n0", [{"operation": "add", "field": "/" + field, "value": None}]))[:400])
    for n in ("nullDef", "nullArr", "nullFlag"):
        kind = {"nullDef": "x", "nullArr": ["x"], "nullFlag": True}[n]
        log(f"[null default {n}] create", create(NEST, "d-" + n, {n: kind})[0], "PATCH remove:", show(idm("PATCH", f"{p}/d-{n}", [{"operation": "remove", "field": "/" + n}])))
        log("    PUT null:", show(idm("PUT", f"{p}/d-{n}", {"plain": "a", n: None}, {"If-Match": "*"})))
        log("    PUT omitted:", show(idm("PUT", f"{p}/d-{n}", {"plain": "b"}, {"If-Match": "*"})))
        log("    script PUT null:", show(ev(f"openidm.update('{p}/d-{n}', null, {{plain: 'c', {n}: null}})")))


def sixth():
    """An unset or empty value where a declaration is behaviour of its own, and a selector on a PATCH that changes something."""
    p = f"managed/{SRC}"
    for name, body in {"enc null": {"enc": None}, "calc null": {"calc": None}, "calc empty": {"calc": []}, "calc value": {"calc": ["x"]},
                       "manyF string": {"manyF": "x"}, "manyF number": {"manyF": 5}, "oneF number": {"oneF": 5}}.items():
        rid = "e" + name.replace(" ", "")
        log(f"[create {name}]", show(create(SRC, rid, {"plain": "p", **body})))
        log("    then script read:", show(ev(f"var r = openidm.read('{p}/{rid}', null, ['*', 'calc', 'enc']); r === null ? 'absent' : {{calc: r.calc, enc: 'enc' in r ? r.enc : 'ABSENT'}}")))
    create(SRC, "eput", {"plain": "p"})
    for name, body in {"enc null": {"enc": None}, "calc null": {"calc": None}, "calc empty": {"calc": []}, "calc value": {"calc": ["x"]}, "calc wrong type": {"calc": "x"}}.items():
        log(f"[PUT {name}]", show(idm("PUT", f"{p}/eput", {"plain": name, **body}, {"If-Match": "*"})))
    create(SRC, "epat", {"plain": "p"})
    for i, fields in enumerate(("oneF", "oneF,plain", "*,oneF", "*_ref", "oneT", "*")):
        log(f"[changed PATCH _fields={fields}]", show(idm("PATCH", f"{p}/epat?_fields={fields}", [{"operation": "replace", "field": "/plain", "value": f"c{i}"}])))
    log("[unchanged PATCH _fields=oneF]", show(idm("PATCH", f"{p}/epat?_fields=oneF", [{"operation": "replace", "field": "/plain", "value": "c5"}])))
    calc = lambda op, *value: {"operation": op, "field": "/calc", **({"value": value[0]} if value else {})}
    for name, ops in {"replace": [calc("replace", ["x"])], "replace empty": [calc("replace", [])], "add": [calc("add", ["x"])], "remove": [calc("remove")],
                      "add an item": [{"operation": "add", "field": "/calc/-", "value": "x"}], "add then remove": [calc("add", ["x"]), calc("remove")]}.items():
        log(f"[PATCH calc {name}]", show(idm("PATCH", f"{p}/epat", ops)))
        log("    with /plain:", show(idm("PATCH", f"{p}/epat", [*ops, {"operation": "replace", "field": "/plain", "value": name}])))
        log("    then:", show(idm("GET", f"{p}/epat?_fields=plain,calc")))
    for i, mail in enumerate(("\u5f20@example.com", "a@\u672c.example", "a@\u672c.com", "\" \"@example.com", "\"a\"@example.com", "\"a  b\"@example.com", "\" a\"@example.com",
                              "\u03b1@example.com", "\u0436@example.com", "a@\u0436.com", "e\u0301@example.com", "\u00df@example.com")):
        log(f"[mail {json.dumps(mail)}]", show(create(SRC, f"ma{i}", {"pMail": mail}))[:200])


def seventh():
    """A PATCH whose operations leave the record as it was: which of them are judged all the same?"""
    p = f"managed/{SRC}"
    nowhere = {"_ref": f"managed/{TGT}/zz-none", "_refProperties": {}}
    there = {"_ref": f"managed/{TGT}/t1", "_refProperties": {}}
    op = lambda kind, field, *value: {"operation": kind, "field": field, **({"value": value[0]} if value else {})}
    create(SRC, "can", {"plain": "p"})
    log("[PUT drops the default]", show(idm("PUT", f"{p}/can", {"plain": "p"}, {"If-Match": "*"})))
    other = op("replace", "/plain", "q")
    cases = {
        "control: same value": [op("replace", "/plain", "p")],
        "remove an absent defaulted": [op("remove", "/zready")],
        "add then remove an absent defaulted": [op("add", "/zready", True), op("remove", "/zready")],
        "remove an absent plain": [op("remove", "/nstr")],
        "wrong type, then back": [op("replace", "/plain", 5), op("replace", "/plain", "p")],
        "too short, then removed": [op("add", "/minLen", "a"), op("remove", "/minLen")],
        "link to nothing, then removed": [op("add", "/oneF", nowhere), op("remove", "/oneF")],
        "link, then removed": [op("add", "/oneF", there), op("remove", "/oneF")],
        "remove an unset has-one": [op("remove", "/oneF")],
        "replace an unset has-one with null": [op("replace", "/oneF", None)],
        "remove an unset has-many": [op("remove", "/manyF")],
        "replace an unset has-many with []": [op("replace", "/manyF", [])],
        "link to nothing in a has-many, then removed": [op("add", "/manyF/-", nowhere), op("remove", "/manyF")],
    }
    log("minLen is declared:", props.get("minLen"))
    for name, ops in cases.items():
        log(f"[{name}]", show(idm("PATCH", f"{p}/can", ops)))
        log("    links after:", show(idm("GET", f"{p}/can?_fields=plain,zready,oneF,manyF")))
        log("    with another change:", show(idm("PATCH", f"{p}/can", [*ops, other])))
        idm("PUT", f"{p}/can", {"plain": "p"}, {"If-Match": "*"})


def eighth():
    """The computed shapes alpha_user declares, policies on values that are not strings, and PATCH on lists."""
    p = f"managed/{SHAPE}"
    op = lambda kind, field, *value: {"operation": kind, "field": field, **({"value": value[0]} if value else {})}
    log("[shapes bare]", show(create(SHAPE, "s0", {})), "| GET", show(idm("GET", f"{p}/s0")), "| named", show(idm("GET", f"{p}/s0?_fields=roles,assign")))
    log("    script read:", show(ev(f"openidm.read('{p}/s0')")), "| query:", show(idm("GET", f"{p}?_queryFilter=_id+eq+%22s0%22")))
    for n in ("roles", "assign"):
        for label, value in {"null": None, "empty": [], "value": ["x"], "object": [{"_ref": "a/b"}], "string": "x"}.items():
            log(f"[{n} {label}] create", show(create(SHAPE, f"s-{n}-{label}", {"str": "a", n: value})), "| PUT", show(idm("PUT", f"{p}/s0", {"str": label, n: value}, {"If-Match": "*"})))
        for label, ops in {"replace": [op("replace", f"/{n}", ["x"])], "remove": [op("remove", f"/{n}")]}.items():
            log(f"[{n} PATCH {label}]", show(idm("PATCH", f"{p}/s0", ops)))
    user = str(uuid.uuid4())
    st, b = idm("PUT", f"managed/alpha_user/{user}", {"userName": f"zzr6-{user[:8]}", "givenName": "zz", "sn": "zz", "mail": "zz@example.com",
                                                      "effectiveRoles": ["x"], "effectiveAssignments": ["x"]}, {"If-None-Match": "*"})
    pick = lambda b: {k: b.get(k, "ABSENT") for k in ("effectiveRoles", "effectiveAssignments", "message", "detail")} if isinstance(b, dict) else b
    log("[alpha_user create]", st, json.dumps(pick(b)))
    st, b = idm("GET", f"managed/alpha_user/{user}")
    log("    GET", st, json.dumps(pick(b)), "| DELETE", idm("DELETE", f"managed/alpha_user/{user}")[0])

    values = {"numMin": [0, 5, 55], "numMax": [5, 55], "numNe": [0, 5], "boolNe": [False, True], "objNe": [{}, {"p": "x"}], "arrNe": [[], [""], ["x"]], "arrMin": [[], ["x"]], "arrNullNe": [None, [], ["x"]]}
    for n, tries in values.items():
        for i, v in enumerate(tries):
            log(f"[{n} {json.dumps(v)}]", show(create(SHAPE, f"p-{n}-{i}", {n: v}))[:300])
    for label, body in {"both omitted": {}, "both null": {"bare": None, "ne": None}, "both empty": {"bare": [], "ne": []}, "null bare": {"bare": None, "ne": ["x"]}, "null ne": {"bare": ["x"], "ne": None}, "both given": {"bare": ["x"], "ne": ["x"]}}.items():
        log(f"[required arrays, {label}]", show(create(REQARR, "r-" + label.replace(" ", ""), body))[:300])

    cases = {
        "remove by value": [op("remove", "/list", "a")], "remove by a value not there": [op("remove", "/list", "zz")], "remove by a list": [op("remove", "/list", ["a"])],
        "remove the last by value": [op("remove", "/list", "a"), op("remove", "/list", "b")],
        "remove /list/0": [op("remove", "/list/0")], "add /list/0": [op("add", "/list/0", "n")], "replace /list/0": [op("replace", "/list/0", "n")],
        "replace /list/9": [op("replace", "/list/9", "n")], "add /list/-": [op("add", "/list/-", "n")], "add /list": [op("add", "/list", ["n"])], "replace /list/-": [op("replace", "/list/-", "n")],
        "remove a string by its value": [op("remove", "/str", "s")], "remove a string by another": [op("remove", "/str", "zz")],
        "add into an absent object": [op("add", "/deep/p", "x")], "replace into an absent object": [op("replace", "/deep/p", "x")], "remove from an absent object": [op("remove", "/deep/p")], "add two levels down": [op("add", "/deep/q/r", "x")],
    }
    for label, ops in cases.items():
        rid = "l" + "".join(c for c in label if c.isalnum())
        create(SHAPE, rid, {"list": ["a", "b", "a"], "str": "s"})
        log(f"[PATCH {label}]", show(idm("PATCH", f"{p}/{rid}", ops))[:300])
    for label, ops in {"add /list/-": [op("add", "/list/-", "n")], "add /list/0": [op("add", "/list/0", "n")], "remove by value": [op("remove", "/list", "a")], "remove /list/0": [op("remove", "/list/0")], "replace /list/0": [op("replace", "/list/0", "n")]}.items():
        rid = "u" + "".join(c for c in label if c.isalnum())
        create(SHAPE, rid, {"str": "s"})
        log(f"[PATCH unset list, {label}]", show(idm("PATCH", f"{p}/{rid}", ops))[:300])


def ninth():
    """What `shapes` left out."""
    p = f"managed/{EXTRA}"
    op = lambda kind, field, *value: {"operation": kind, "field": field, **({"value": value[0]} if value else {})}
    log("[extras bare]", show(create(EXTRA, "e0", {})), "| GET", show(idm("GET", f"{p}/e0")), "| script", show(ev(f"openidm.read('{p}/e0')")))
    tries = {"calcFlat": [["x"]], "calcNoFlat": [["x"]], "calcNowhere": [["x"]], "arrMax": [[], ["x", "y"], ["long"]], "arrEmptyNe": [[], None, ["x"]], "numText": [0, 5]}
    for n, values in tries.items():
        for i, v in enumerate(values):
            log(f"[{n} {json.dumps(v)}]", show(create(EXTRA, f"e-{n}-{i}", {n: v}))[:300])
    start = {"items": [{"w": "a"}], "list": ["a"], "str": "s"}
    cases = {
        "increment absent": [op("increment", "/count", 2)], "increment twice": [op("increment", "/count", 2), op("increment", "/count", 3)], "increment by text": [op("increment", "/count", "2")],
        "increment a string": [op("increment", "/str", 1)], "increment without a value": [op("increment", "/count")],
        "replace in an item": [op("replace", "/items/0/w", "n")], "replace past the end": [op("replace", "/items/5/w", "n")], "add past the end": [op("add", "/items/5/w", "n")],
        "remove past the end": [op("remove", "/items/5/w")], "replace below a string item": [op("replace", "/list/0/w", "n")], "replace past the end of strings": [op("replace", "/list/5/w", "n")],
    }
    for label, ops in cases.items():
        rid = "x" + "".join(c for c in label if c.isalnum())
        create(EXTRA, rid, start)
        log(f"[PATCH {label}]", show(idm("PATCH", f"{p}/{rid}", ops))[:300], "| after", show(idm("GET", f"{p}/{rid}?_fields=count,str,items,list"))[:300])


def cleanup():
    for typ in MINE:
        st, b = idm("GET", f"managed/{typ}?_queryFilter=true&_fields=_id")
        for row in (b.get("result", []) if st == 200 else []):
            idm("DELETE", f"managed/{typ}/{row['_id']}")
    now = config()
    kept = [o for o in now["objects"] if o["name"] not in MINE]
    if len(kept) != len(now["objects"]):
        log("remove types", put_config({**now, "objects": kept}))
    log("config equals the original:", config() == original)


PARTS = os.environ.get("PARTS", "reads policies updates lengths nested edges cancelled shapes extras").split()
try:
    if install():
        for part, run in (("reads", main), ("policies", second), ("updates", third), ("lengths", fourth), ("nested", fifth), ("edges", sixth), ("cancelled", seventh), ("shapes", eighth), ("extras", ninth)):
            if part in PARTS:
                run()
finally:
    cleanup()
PY
