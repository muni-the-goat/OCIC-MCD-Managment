import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import test from "node:test";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const source = readFileSync(new URL("../src/lib/roles.ts", import.meta.url), "utf8");
const roles = {};
vm.runInNewContext(
  ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText,
  { exports: roles }
);

const ALL = [
  "admin",
  "vice_president",
  "head_of_department",
  "vp_assistant",
  "coordinator",
  "manager",
  "staff",
];

test("a Coordinator edits someone else's report but does not delete it", () => {
  assert.deepEqual(
    ALL.filter((role) => roles.canEditAnyReport(role)),
    ["admin", "head_of_department", "coordinator"]
  );
  assert.deepEqual(
    ALL.filter((role) => roles.canManageAnyReport(role)),
    ["admin", "head_of_department"]
  );
});

test("only a Coordinator's edit to someone else's report stays filed", () => {
  assert.deepEqual(
    ALL.filter((role) => roles.editKeepsReportFiled(role, false)),
    ["coordinator"]
  );
  assert.deepEqual(ALL.filter((role) => roles.editKeepsReportFiled(role, true)), []);
});

test("only an Admin and a Coordinator submit a report for someone else", () => {
  assert.deepEqual(
    ALL.filter((role) => roles.canSubmitForOthers(role)),
    ["admin", "coordinator"]
  );
});

test("a report is submitted only for someone in a department, off the projects side", () => {
  assert.deepEqual(
    ALL.filter((role) =>
      roles.canBeSubmittedFor({ role, department: "multimedia" })
    ),
    ["admin", "head_of_department", "coordinator", "manager", "staff"]
  );
  assert.equal(roles.canBeSubmittedFor({ role: "staff", department: null }), false);
});
