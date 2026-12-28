/** What a user type's date attributes store, as the tenant answered on 2026-12-29 (docs/api/10, "Date attributes in a filter"). */
import { afterAll, beforeAll, expect, it } from "vitest";
import { expectEmulationFailure } from "../../src/harness/emulation-guard.ts";
import { IdmConfig, IdmEmulator, type Document, type ManagedType } from "../../src/idm/index.ts";
import { RhinoRunner } from "../../src/runner.ts";

const dates = { schema: { properties: { frIndexedDate2: { type: "string" }, description: { type: "string" } } } };
const types = ["alpha_user", "thing"].map((name) => ({ name, ...dates })) as unknown as ManagedType[];
const user = "managed/alpha_user/00000000-0000-4000-8000-000000000001";

let runner: RhinoRunner;
beforeAll(async () => { runner = await RhinoRunner.spawn(); }, 60_000);
afterAll(async () => { await runner?.close(); });
const fresh = () => new IdmEmulator(new IdmConfig({ sync: { mappings: [] }, managed: { objects: types } }), runner);
const make = async (emu: IdmEmulator, path: string, body: Document) =>
  emu.request({ method: "PUT", path, headers: { "If-None-Match": "*" }, body });
const refusal = (value: string) => "The request cannot be processed because an error occurred while encoding the values for the field '/frIndexedDate2': " +
  `'Could not parse the JSON value '${value}' as an ISO 8601 date and time'`;

it.each([
  ["2026-06-01T00:00:00Z", "2026-06-01T00:00:00Z"],
  ["20260601000000Z", "2026-06-01T00:00:00Z"],
  ["20260601000000.5Z", "2026-06-01T00:00:00.500Z"],
  ["20260601100000+1000", "2026-06-01T10:00:00+10:00"],
  ["2026-06-01T00:00Z", "2026-06-01T00:00:00Z"],
  ["2026-06-01T00:00-03:30", "2026-06-01T00:00:00-03:30"],
  ["2026-06-01T00:00:00.000Z", "2026-06-01T00:00:00Z"],
  ["2026-06-01T00:00:00.0009Z", "2026-06-01T00:00:00Z"],
  ["2026-06-01T00:00:00.1239+10:00", "2026-06-01T00:00:00.123+10:00"],
  ["2026-06-01T10:00:00+10", "2026-06-01T10:00:00+10:00"],
  ["2026-06-01T00:00:00-00:00", "2026-06-01T00:00:00Z"],
  ["2026-06-01t00:00:00z", "2026-06-01T00:00:00Z"],
  ["0000-01-01T00:00:00Z", "0001-01-01T00:00:00Z"],
])("stores %s as %s, on a create and an update", async (written, stored) => {
  const emu = fresh();
  expect(await make(emu, user, { frIndexedDate2: written })).toMatchObject({ status: 201, body: { frIndexedDate2: stored } });
  await emu.request({ method: "PATCH", path: user, body: [{ operation: "replace", field: "/frIndexedDate2", value: "2001-01-01T00:00:00Z" }] });
  expect(await emu.request({ method: "PATCH", path: user, body: [{ operation: "replace", field: "/frIndexedDate2", value: written }] }))
    .toMatchObject({ status: 200, body: { frIndexedDate2: stored } });
  expect(await emu.request({ method: "GET", path: user })).toMatchObject({ body: { frIndexedDate2: stored } });
});

it.each(["2026-06-01", "2026-06-01T00:00:00", "2026-06-01T00:00:00+1000", "2026-06-01T00Z", "2026-02-30T00:00:00Z", "2026-06-01T24:00:00Z", "2026-06-01 00:00:00Z", "notadate", "2026", ""])(
  "refuses %j and keeps what was stored", async (value) => {
    const emu = fresh();
    await make(emu, user, { frIndexedDate2: "2026-06-01T00:00:00Z" });
    const { status, body } = await emu.request({ method: "PATCH", path: user, body: [{ operation: "replace", field: "/frIndexedDate2", value }] });
    expect([status, String((body as Document).message).replaceAll("&#39;", "'").replaceAll("&#43;", "+")]).toEqual([400, refusal(value)]);
    expect(await emu.request({ method: "GET", path: user })).toMatchObject({ body: { frIndexedDate2: "2026-06-01T00:00:00Z" } });
  });

it("is a fault for an offset past the ones measured", async () => {
  expectEmulationFailure('idm-date/write: managed alpha_user/frIndexedDate2: a date written as "2026-06-01T00:00:00+19:00"');
  expect((await make(fresh(), user, { frIndexedDate2: "2026-06-01T00:00:00+19:00" })).status).toBe(501);
});

it("leaves other properties and other types alone", async () => {
  const emu = fresh();
  expect(await make(emu, user, { description: "2026-06-01" })).toMatchObject({ status: 201, body: { description: "2026-06-01" } });
  expect(await make(emu, "managed/thing/t1", { frIndexedDate2: "2026-06-01" })).toMatchObject({ status: 201, body: { frIndexedDate2: "2026-06-01" } });
});
