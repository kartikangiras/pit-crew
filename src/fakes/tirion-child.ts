// The detached process behind FakeTirion. It keeps working when the process that launched it is killed.
import { tmpdir } from "node:os";
import { runFakeTirionChild, type ChildArgs } from "./tirion-child-run.ts";

process.exit(await runFakeTirionChild(JSON.parse(process.argv[2]!) as ChildArgs, tmpdir()));
