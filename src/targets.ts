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

const DRIVER_DIRS: Record<string, string> = { mssql: "sqlserver", mariadb: "mysql", cockroachdb: "cockroachdb" };

export const isDatabaseName = (db: string): boolean => /^[a-z0-9][a-z0-9-]*$/.test(db);

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function targetFor(db: string, node: number): Target {
  if (!isDatabaseName(db)) throw new Error(`"${db}" is not a database name`);
  const name = escape(db);
  return {
    only: `${db}-${node}`,
    jobRegex: `\\(${node}\\) / ${name}( \\(\\d+\\))?$`,
    evidenceRegex: `^evidence-${name}(-\\d+)?-node-${node}-linux$`,
    coverageRegex: `^coverage-${name}(-\\d+)?-node-${node}-linux$`,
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
  return Number(/ \((\d+)\)$/.exec(name)?.[1] ?? 0);
}

/** The part number of an artifact such as `evidence-oracle-2-node-22-linux`; 0 for a job that is not split. */
export function partOfArtifact(name: string): number {
  return Number(/^[a-z]+-.+?-(\d+)-node-\d+-linux$/.exec(name)?.[1] ?? 0);
}
