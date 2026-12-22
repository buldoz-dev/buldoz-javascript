/** Imports a project file outside its boundary: refused by the read allowance (19 § Import boundary). */
import * as project from "@buldoz-dev/buldoz/provider";
import { PREFIX } from "../shared/prefix.ts";

export class Leaky extends project.Resource {
  static override fields = { leak_id: project.output("string", { identifier: true }) };
  create(): project.Values {
    return { leak_id: PREFIX };
  }
}
