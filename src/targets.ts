/** Where a database's jobs, artifacts and driver code are, worked out in plain code from the database and the Node version. */
export interface Target {
  /** The `only` input of `tests.yml`, such as `oracle-22`. */
  only: string;
  /** Matches the job, or each of its parts: `tests-linux (22) / oracle`, `tests-linux (22) / oracle (2)`. */
  jobRegex: string;
  /** Matches `evidence-oracle-node-22-linux` and `evidence-oracle-1-node-22-linux`. */
  evidenceRegex: string;
  coverageRegex: string;
  driverDir: string;
}

/** Databases whose driver folder has another name. Every other database has the folder `src/driver/<database>`. */
const DRIVER_DIRS: Record<string, string> = {
  mssql: "sqlserver",
  mariadb: "mysql",
  mysql_mariadb: "mysql",
  mysql_mariadb_latest: "mysql",
};

/** Real names include `mysql_mariadb_latest` and `better-sqlite3`. */
export const isDatabaseName = (db: string): boolean => /^[a-z0-9][a-z0-9_-]*$/.test(db);

// After the database in a job or artifact name come a part number (`cockroachdb (2)`, `cockroachdb-2`: a small whole
// number) or a version (`postgres (14.22)`, `postgres-14.22`: it has a dot), never both.
const PART = String.raw`\d{1,2}`;
const VERSION = String.raw`\d+\.\d+`;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function targetFor(db: string, node: number): Target {
  if (!isDatabaseName(db)) throw new Error(`"${db}" is not a database name`);
  const name = escape(db);
  return {
    only: `${db}-${node}`,
    jobRegex: `\\(${node}\\) / ${name}( \\((${PART}|${VERSION})\\))?$`,
    evidenceRegex: `^evidence-${name}(-(${PART}|${VERSION}))?-node-${node}-linux$`,
    coverageRegex: `^coverage-${name}(-(${PART}|${VERSION}))?-node-${node}-linux$`,
    driverDir: `src/driver/${DRIVER_DIRS[db] ?? db}`,
  };
}

/** A whole-pipeline run: every database, every Node version. */
export const WHOLE_PIPELINE: Target = {
  only: "all",
  jobRegex: ".",
  evidenceRegex: "^evidence-",
  coverageRegex: "^coverage-",
  driverDir: "",
};

/** The part number of a job name such as `… / oracle (2)`; 0 for a job that is not split. */
export function partOfJob(name: string): number {
  return Number(new RegExp(` \\((${PART})\\)$`).exec(name)?.[1] ?? 0);
}

/** The part number of an artifact such as `evidence-oracle-2-node-22-linux`; 0 for a job that is not split. */
export function partOfArtifact(name: string): number {
  return Number(new RegExp(`-(${PART})-node-\\d+-[a-z]+$`).exec(name)?.[1] ?? 0);
}

/** The version of a job such as `… / postgres (14.22)`; "" for a job without one. */
export function versionOfJob(name: string): string {
  return new RegExp(` \\((${VERSION})\\)$`).exec(name)?.[1] ?? "";
}

/** The version of an artifact such as `evidence-postgres-14.22-node-22-linux`; "" for a job without one. */
export function versionOfArtifact(name: string): string {
  return new RegExp(`-(${VERSION})-node-\\d+-[a-z]+$`).exec(name)?.[1] ?? "";
}
