// Canonical identity layout inventory and collision policy for Node and Rhino.
// Node requires this asset; mockPreamble reads these bytes, never host functions.
// Guard-only documented fields enable no getter or write layout.
var __rhinoLocalIdentityPolicy = (function () {
  var families = [
    [/^fr-attr-str([1-5])$/i, "frUnindexedString", "single", null],
    [/^fr-attr-istr([1-9]|1[0-9]|20)$/i, "frIndexedString", "single", null],
    [/^fr-attr-multi([1-5])$/i, "frUnindexedMultivalued", "multi", null],
    [/^fr-attr-imulti([1-5])$/i, "frIndexedMultivalued", "multi", null],
    [/^fr-attr-int([1-5])$/i, "frUnindexedInteger", "single", "integer"],
    [/^fr-attr-iint([1-5])$/i, "frIndexedInteger", "single", "integer"],
    [/^fr-attr-date([1-5])$/i, "frUnindexedDate", "single", "date"],
    [/^fr-attr-idate([1-5])$/i, "frIndexedDate", "single", "date"],
  ];
  // Standard LDAP attributes are multi-valued in DS: one value is a string in
  // IDM, several are an array, none removes it. sn is required, so none is a
  // violation; mail, givenName and telephoneNumber are not.
  var standard = {
    givenName: {
      field: "givenName",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    sn: {
      field: "sn",
      none: "violation",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    mail: {
      field: "mail",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    telephoneNumber: {
      field: "telephoneNumber",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    // Measured 2026-12-27 (docs/api/14-am-identity-attributes.md).
    displayName: {
      field: "displayName",
      none: "remove",
      one: "scalar",
      many: "violation",
      syntax: null,
    },
    description: {
      field: "description",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    street: {
      field: "postalAddress",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    l: {
      field: "city",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    st: {
      field: "stateProvince",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    postalCode: {
      field: "postalCode",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    co: {
      field: "country",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    labeledURI: {
      field: "profileImage",
      none: "remove",
      one: "scalar",
      many: "array",
      syntax: null,
    },
    "iplanet-am-user-alias-list": {
      field: "aliasList",
      none: "empty",
      one: "array",
      many: "array",
      syntax: null,
    },
    "fr-idm-preferences": {
      field: "preferences",
      none: "remove",
      one: "scalar",
      many: "unmeasured",
      syntax: "json",
    },
    uid: {
      field: "userName",
      none: "unmeasured",
      one: "scalar",
      many: "unmeasured",
      syntax: "unique",
    },
    inetUserStatus: {
      field: "accountStatus",
      none: "null error",
      one: "scalar",
      many: "unmeasured",
      syntax: "status",
    },
  };
  // Documented ordinary IDM targets whose AM write layout is not measured here.
  // Guard-only inventory: these names do not enable getters or writes.
  var documentedFields = [
    "userName",
    "cn",
    "accountStatus",
    "displayName",
    "description",
    "password",
    "postalAddress",
    "city",
    "stateProvince",
    "postalCode",
    "country",
    "aliasList",
    "applications",
    "ownerOfApp",
    "assignedDashboard",
    "assignments",
    "consentedMappings",
    "reports",
    "manager",
    "passwordLastChangedTime",
    "passwordExpirationTime",
    "groups",
    "roles",
    "kbaInfo",
    "preferences",
    "profileImage",
    "adminOfOrg",
    "ownerOfOrg",
    "memberOfOrg",
    "memberOfOrgIDs",
    "taskPrincipals",
    "deviceProfiles",
    "devicePrintProfiles",
    "webauthnDeviceProfiles",
    "oathDeviceProfiles",
    "pushDeviceProfiles",
    "fr-idm-custom-attrs",
  ];
  // DS attribute names have no case; the layouts are keyed by the usual spelling.
  function canonicalName(name) {
    var folded = String(name).toLowerCase();
    var known = Object.keys(standard).filter(function (one) {
      return one.toLowerCase() === folded;
    })[0];
    if (known !== undefined) {
      return known;
    }
    return /^fr-(attr|idm)-/i.test(name) || folded === "cn" ? folded : String(name);
  }
  function collisionReason(property) {
    if (property.charAt(0) === "_") {
      return "reserved record metadata";
    }
    if (
      documentedFields.indexOf(property) !== -1 ||
      Object.keys(standard).some(function (name) {
        var layout = standard[name];
        return layout !== undefined && layout.field === property;
      }) ||
      families.some(function (family) {
        // Keep the measured family's numeric bounds, replacing only its AM prefix.
        var pattern = family[0].source.replace(
          /^\^fr-attr-[^(]+/,
          "^" + family[1],
        );
        return new RegExp(pattern).test(property);
      })
    ) {
      return "another AM attribute's IDM field";
    }
    return null;
  }
  return {
    families: families,
    standard: standard,
    canonicalName: canonicalName,
    collisionReason: collisionReason,
  };
})();

// CommonJS in Node; the same text runs as a global-scope script in Rhino.
if (typeof module !== "undefined" && module.exports) {
  module.exports = __rhinoLocalIdentityPolicy;
}
