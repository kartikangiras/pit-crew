import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isDatabaseName, partOfArtifact, partOfJob, targetFor, versionOfArtifact, versionOfJob } from "../src/targets.ts";
import type { RunJobs } from "../src/timekeeper/job-table.ts";

const { runs } = JSON.parse(readFileSync(new URL("./data/typeorm-13-runs.json", import.meta.url), "utf8")) as { runs: RunJobs[] };

// The linux jobs of every real run: `tests-linux (22) / postgres (14.22)`, `tests-linux (26) / cockroachdb (3)`, …
const JOB = /^tests-linux \((\d+)\) \/ ([a-z0-9_-]+)(?: \((\d+(?:\.\d+)?)\))?$/;
const jobNames = [...new Set(runs.flatMap((r) => r.jobs.map((j) => j.name)).filter((n) => n.startsWith("tests-linux")))].sort();

// The real artifact names of a run (from the first real run, baseline-1).
const ARTIFACTS = [
  "coverage-oracle-node-22-linux", "coverage-oracle-node-26-linux",
  "evidence-better-sqlite3-node-22-linux", "evidence-better-sqlite3-node-26-linux",
  "evidence-cockroachdb-1-node-26-linux", "evidence-cockroachdb-2-node-26-linux", "evidence-cockroachdb-3-node-26-linux",
  "evidence-cockroachdb-4-node-26-linux", "evidence-cockroachdb-5-node-26-linux", "evidence-cockroachdb-6-node-26-linux",
  "evidence-mongodb-node-22-linux", "evidence-mongodb-node-26-linux", "evidence-mssql-node-22-linux", "evidence-mssql-node-26-linux",
  "evidence-mysql_mariadb-node-22-linux", "evidence-mysql_mariadb-node-26-linux",
  "evidence-mysql_mariadb_latest-node-22-linux", "evidence-mysql_mariadb_latest-node-26-linux",
  "evidence-oracle-node-22-linux", "evidence-oracle-node-26-linux",
  "evidence-postgres-14.22-node-22-linux", "evidence-postgres-14.22-node-26-linux",
  "evidence-postgres-17.9-node-22-linux", "evidence-postgres-17.9-node-26-linux",
  "evidence-sap-node-22-linux", "evidence-sap-node-26-linux", "evidence-spanner-node-22-linux", "evidence-spanner-node-26-linux",
  "evidence-sqljs-node-22-linux", "evidence-sqljs-node-26-linux", "evidence-sqljs-node-26-windows",
  "evidence-better-sqlite3-node-26-windows", "coverage-sqljs-node-22-linux", "coverage-sqljs-node-26-linux", "coverage-sqljs-node-26-windows",
];

describe("every real job name", () => {
  it("is in the fixture, with the databases of the real table", () => {
    const dbs = new Set(jobNames.map((n) => JOB.exec(n)![2]));
    expect(jobNames.every((n) => JOB.test(n))).toBe(true);
    expect([...dbs].sort()).toEqual(["better-sqlite3", "cockroachdb", "mongodb", "mssql", "mysql_mariadb", "mysql_mariadb_latest", "oracle", "postgres", "sap", "spanner", "sqljs"]);
  });
  it("is found by its own target and by no other database or Node version", () => {
    for (const name of jobNames) {
      const [, node, db, suffix] = JOB.exec(name)!;
      const target = targetFor(db!, Number(node));
      expect(isDatabaseName(db!)).toBe(true);
      expect(new RegExp(target.jobRegex).test(name), name).toBe(true);
      const found = jobNames.filter((other) => new RegExp(target.jobRegex).test(other));
      const expected = jobNames.filter((other) => {
        const m = JOB.exec(other)!;
        return m[1] === node && m[2] === db;
      });
      expect(found, name).toEqual(expected);
      // A part number is a small whole number, a version has a dot.
      expect(partOfJob(name), name).toBe(suffix !== undefined && !suffix.includes(".") ? Number(suffix) : 0);
      expect(versionOfJob(name), name).toBe(suffix?.includes(".") ? suffix : "");
    }
  });
  it("knows the Postgres versions from the part numbers", () => {
    expect(partOfJob("tests-linux (22) / postgres (14.22)")).toBe(0);
    expect(versionOfJob("tests-linux (22) / postgres (14.22)")).toBe("14.22");
    expect(partOfJob("tests-linux (26) / cockroachdb (6)")).toBe(6);
    expect(versionOfJob("tests-linux (26) / cockroachdb (6)")).toBe("");
    expect(partOfJob("tests-linux (22) / mysql_mariadb")).toBe(0);
  });
});

describe("every real artifact name", () => {
  const select = (kind: "evidence" | "coverage", db: string, node: number) => {
    const target = targetFor(db, node);
    const re = new RegExp(kind === "evidence" ? target.evidenceRegex : target.coverageRegex);
    return ARTIFACTS.filter((a) => re.test(a));
  };
  it("is found by the target of its database, on its Node version, on Linux", () => {
    expect(select("evidence", "mysql_mariadb", 22)).toEqual(["evidence-mysql_mariadb-node-22-linux"]);
    expect(select("evidence", "mysql_mariadb_latest", 26)).toEqual(["evidence-mysql_mariadb_latest-node-26-linux"]);
    expect(select("evidence", "postgres", 22)).toEqual(["evidence-postgres-14.22-node-22-linux", "evidence-postgres-17.9-node-22-linux"]);
    expect(select("evidence", "cockroachdb", 26)).toHaveLength(6);
    expect(select("evidence", "cockroachdb", 22)).toEqual([]);
    expect(select("evidence", "better-sqlite3", 26)).toEqual(["evidence-better-sqlite3-node-26-linux"]);
    expect(select("evidence", "sqljs", 26)).toEqual(["evidence-sqljs-node-26-linux"]); // not the windows one
    expect(select("coverage", "oracle", 22)).toEqual(["coverage-oracle-node-22-linux"]);
    expect(select("coverage", "mysql_mariadb", 22)).toEqual([]);
    expect(select("coverage", "sqljs", 22)).toEqual(["coverage-sqljs-node-22-linux"]);
  });
  it("gives its part number or its version", () => {
    expect(partOfArtifact("evidence-cockroachdb-3-node-26-linux")).toBe(3);
    expect(partOfArtifact("coverage-oracle-2-node-22-linux")).toBe(2);
    expect(partOfArtifact("evidence-postgres-14.22-node-22-linux")).toBe(0);
    expect(versionOfArtifact("evidence-postgres-14.22-node-22-linux")).toBe("14.22");
    expect(partOfArtifact("evidence-mysql_mariadb_latest-node-26-linux")).toBe(0);
    expect(partOfArtifact("evidence-better-sqlite3-node-26-linux")).toBe(0);
    expect(versionOfArtifact("evidence-cockroachdb-3-node-26-linux")).toBe("");
    for (const name of ARTIFACTS) {
      expect(partOfArtifact(name)).toBe(/cockroachdb-(\d)-/.exec(name)?.[1] === undefined ? 0 : Number(/cockroachdb-(\d)-/.exec(name)![1]));
    }
  });
});

describe("driver folders", () => {
  it("map the real databases", () => {
    expect(targetFor("mysql_mariadb", 22).driverDir).toBe("src/driver/mysql");
    expect(targetFor("mysql_mariadb_latest", 26).driverDir).toBe("src/driver/mysql");
    expect(targetFor("mssql", 22).driverDir).toBe("src/driver/sqlserver");
    for (const db of ["oracle", "postgres", "sap", "spanner", "sqljs", "better-sqlite3", "mongodb", "cockroachdb"]) {
      expect(targetFor(db, 22).driverDir).toBe(`src/driver/${db}`);
    }
  });
  it("refuse names that are not databases", () => {
    for (const bad of ["", "Oracle", "_oracle", "a b", "a/b", "a.b", "a(1)"]) expect(isDatabaseName(bad), bad).toBe(false);
    expect(() => targetFor("a/b", 22)).toThrow(/not a database name/);
  });
});
