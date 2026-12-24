/** The journeys file's `engine` key: tenant settings for every engine, refused by path when wrong. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { JourneysError, loadJourneys, parseJourneys } from "../../src/demo/load.ts";
import { SUCCESS_NODE_ID } from "../../src/aic/constants.ts";
import { configInput } from "./rig.ts";

const file = (engine: unknown): string => JSON.stringify({ ...configInput(), engine });

const settings = {
  esv: { "esv.demo.flag": "on", "esv.demo.unset": null },
  declaredOutcomes: { check: "true" },
  passwordPolicy: { minLength: 8, characterSets: ["1:0123456789"], minCharacterSets: 1 },
  cookieName: "demo-session",
  termsAndConditions: { version: "1", terms: "Be nice.", createDate: "2026-01-01T00:00:00.000Z" },
  attributePolicies: { mail: { policies: { name: "mail" }, requirements: ["REQUIRED", "VALID_EMAIL_ADDRESS_FORMAT"] } },
};

describe("journeys file engine settings", () => {
  it("passes every setting through as given", () => {
    expect(parseJourneys(file(settings)).engine).toEqual(settings);
  });
  it("takes the state a declared node leaves", () => {
    const declaredOutcomes = { check: { outcome: "true", shared: { a: 1 }, transient: { b: "x" } } };
    expect(parseJourneys(file({ declaredOutcomes })).engine).toEqual({ declaredOutcomes });
    const visits = { esvUndeclared: "absent", declaredOutcomes: { check: ["false", declaredOutcomes.check] } };
    expect(parseJourneys(file(visits)).engine).toEqual(visits);
  });
  it("is empty without the key, and the key is not part of the journey config", () => {
    expect(parseJourneys(JSON.stringify(configInput())).engine).toEqual({});
    expect(parseJourneys(file(settings)).config.realm).toBe("alpha");
  });

  const cases: [string, unknown, RegExp][] = [
    ["an unknown setting", { colour: "red" }, /engine\.colour: unknown field/],
    ["a driver hook (http)", { http: {} }, /engine\.http: unknown field/],
    ["a per-request fixture (sessions)", { sessions: {} }, /engine\.sessions: unknown field/],
    ["an engine limit (maxTransitions)", { maxTransitions: 5 }, /engine\.maxTransitions: unknown field/],
    ["an ESV value that is a number", { esv: { "esv.a": 1 } }, /engine\.esv\["esv\.a"\]: must be a string or null/],
    ["an ESV named without its prefix", { esv: { "demo.flag": "x" } }, /engine\.esv\["demo\.flag"\]: must be a full ESV name/],
    ["esv as an array", { esv: [] }, /engine\.esv: must be an object/],
    ["a declared outcome that is not a string", { declaredOutcomes: { check: true } }, /engine\.declaredOutcomes\["check"\]: must be a string/],
    ["an empty list of outcomes", { declaredOutcomes: { check: [] } }, /engine\.declaredOutcomes\["check"\]: must hold an outcome for each visit/],
    ["one bad outcome in a list", { declaredOutcomes: { check: ["true", 1] } }, /engine\.declaredOutcomes\["check"\]\[1\]: must be a string/],
    ["an unknown esvUndeclared", { esvUndeclared: "null" }, /engine\.esvUndeclared: must be "error" or "absent"/],
    ["declared state that is not an object", { declaredOutcomes: { check: { outcome: "true", shared: "x" } } }, /engine\.declaredOutcomes\["check"\]\.shared: must be an object/],
    ["a declared outcome for no node", { declaredOutcomes: { nowhere: "true" } }, /engine\.declaredOutcomes\["nowhere"\]: names no node/],
    ["a fractional minLength", { passwordPolicy: { minLength: 2.5 } }, /engine\.passwordPolicy\.minLength: must be a whole number/],
    ["a character set without a count", { passwordPolicy: { characterSets: ["abc"] } }, /engine\.passwordPolicy\.characterSets\[0\]/],
    ["an unknown password-policy field", { passwordPolicy: { maxLength: 9 } }, /engine\.passwordPolicy\.maxLength: unknown field/],
    ["an empty cookie name", { cookieName: "" }, /engine\.cookieName: must be a non-empty string/],
    ["terms without a version", { termsAndConditions: { terms: "t", createDate: "d" } }, /engine\.termsAndConditions\.version: must be a non-empty string/],
    ["an unmodelled attribute requirement", { attributePolicies: { mail: { policies: {}, requirements: ["MIN_LENGTH"] } } }, /requirements\[0\]: must be one of REQUIRED, VALID_EMAIL_ADDRESS_FORMAT/],
    ["engine as a string", "x", /^invalid journeys file:\n {2}- engine: must be an object$/],
  ];
  it.each(cases)("refuses %s, by its path", (_name, engine, message) => {
    expect(() => parseJourneys(file(engine))).toThrow(JourneysError);
    expect(() => parseJourneys(file(engine))).toThrow(message);
  });

  // Discriminating: a page child is in the `nodes` buckets but not in its tree's node map, so a
  // check of tree maps alone refuses it.
  describe("declaredOutcomes on a page child", () => {
    const paged = (declared: Record<string, string>): string => {
      const input = configInput();
      return JSON.stringify({
        ...input,
        trees: { ...input.trees, paged: { entryNodeId: "pg", nodes: { pg: { nodeType: "PageNode", displayName: "Page", connections: { outcome: SUCCESS_NODE_ID } } } } },
        nodes: { ...input.nodes, PageNode: { pg: { nodes: [{ _id: "inv1", nodeType: "InventedNode", displayName: "Invented" }] } }, InventedNode: { inv1: {} } },
        engine: { declaredOutcomes: declared },
      });
    };
    it("accepts an id that only a page names", () => {
      const loaded = parseJourneys(paged({ inv1: "outcome" }));
      expect(Object.keys(loaded.config.trees["paged"]!.nodes)).not.toContain("inv1");
      expect(loaded.engine.declaredOutcomes).toEqual({ inv1: "outcome" });
    });
    it("the control: an id in no tree and no bucket is still refused", () => {
      expect(() => parseJourneys(paged({ nowhere: "outcome" }))).toThrow(/engine\.declaredOutcomes\["nowhere"\]: names no node/);
    });
  });

  it("lists every problem at once", () => {
    try {
      parseJourneys(file({ cookieName: 1, esv: { x: "y" }, colour: 1 }));
      expect.unreachable();
    } catch (error) {
      expect((error as JourneysError).problems).toHaveLength(3);
    }
  });

  const dir = mkdtempSync(join(tmpdir(), "demo-load-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("names the file a refusal came from", () => {
    const path = join(dir, "journeys.json");
    writeFileSync(path, file({ cookieName: 1 }));
    expect(() => loadJourneys(path)).toThrow(`${path}: engine.cookieName: must be a non-empty string`);
  });
});
