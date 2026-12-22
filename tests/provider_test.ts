/**
 * Project providers under Deno (engine spec 19, PP5): the authoring surface's compiled entries. The worker host
 * (the provider process: go-plugin, gRPC, the provider protocol) is tested in provider_host_test.ts.
 */
import { canonicalize } from "../src/jcs.ts";
import * as project from "../src/provider.ts";

function expect(actual: unknown, wanted: unknown): void {
  if (canonicalize(actual) !== canonicalize(wanted)) {
    throw new Error(`got ${JSON.stringify(actual)}, want ${JSON.stringify(wanted)}`);
  }
}

function throws(fn: () => unknown, pattern: RegExp): void {
  try {
    fn();
  } catch (error) {
    if (!(error instanceof project.ProjectError) || !pattern.test(error.message)) {
      throw new Error(`threw ${error}, want ProjectError matching ${pattern}`);
    }
    return;
  }
  throw new Error(`did not throw (want ${pattern})`);
}

// --------------------------------------------------------------------------- compiled entries

class Webhook extends project.Resource {
  static override description = "A webhook.\nMore text.";
  static override fields = {
    url: project.input("string"),
    token: project.input("string", { sensitive: true, required: false }),
    retries: project.input("integer", { default: 3 }),
    region: project.input("string", { createOnly: true, doc: "where it lives" }),
    payload: project.input("any", { required: false }),
    hook_id: project.output("string", { identifier: true }),
    secret: project.output("string", { sensitive: true }),
  };
  static override timeouts = { delete: "PT1M", create: "PT5M" };
  static override createBeforeDestroy = false;
  create(): project.Values {
    return {};
  }
  read(): null {
    return null;
  }
  update(): null {
    return null;
  }
  delete(): void {}
}

Deno.test("compileEntry: the entry buldoz-python compiles from the same declaration (19 § Authoring)", () => {
  expect(project.compileEntry(Webhook, "hooks"), {
    entry_version: "0.1",
    type: "hooks:Webhook",
    schema: {
      type: "object",
      additionalProperties: false,
      properties: {
        url: { type: "string" },
        token: { type: "string" },
        retries: { type: "integer" },
        region: { type: "string", description: "where it lives" },
        payload: {},
        hook_id: { type: "string" },
        secret: { type: "string" },
      },
      required: ["region", "url"],
    },
    identity: { primary: [["hook_id"]], location: "global", assigned: "provider" },
    ownership: { strategy: "state_only", idempotency: "none" },
    observe: { bulk: false, selectors: ["by_ids"] },
    names: {
      "/url": "url",
      "/token": "token",
      "/retries": "retries",
      "/region": "region",
      "/payload": "payload",
      "/hook_id": "hook_id",
      "/secret": "secret",
    },
    read_only: [["hook_id"], ["secret"]],
    schema_version: 1,
    create_only: [["region"]],
    timeouts: { create: "PT5M", delete: "PT1M" },
    cbd_default: false,
    properties: { "/token": { sensitive: true }, "/retries": { default: 3 }, "/secret": { sensitive: true } },
    description: "A webhook.",
  });
});

Deno.test("compileEntry: no read → not observable; no update → every input create_only", () => {
  class Seed extends project.Resource {
    static override schemaVersion = 2;
    static override fields = {
      b: project.input("string"),
      a: project.input("object"),
      seed_id: project.output("string", { identifier: true }),
    };
    create(): project.Values {
      return {};
    }
  }
  const entry = project.compileEntry(Seed, "cmd");
  expect(entry.observe, { bulk: false, selectors: [] });
  expect(entry.create_only, [["a"], ["b"]]);
  expect(entry.schema_version, 2);
  expect(project.operationsOf(Seed), ["create"]);
});

Deno.test("compileEntry: tags ownership (19 § Authoring, entry facts)", () => {
  class Marker extends project.Resource {
    static override ownership = "tags" as const;
    static override fields = {
      labels: project.input("object", { tags: true, required: false }),
      marker_id: project.output("string", { identifier: true }),
    };
    create(): project.Values {
      return {};
    }
    read(): null {
      return null;
    }
    list(): project.Values[] {
      return [];
    }
  }
  const entry = project.compileEntry(Marker, "hooks");
  expect(entry.ownership, {
    strategy: "tags",
    tag_property: ["labels"],
    tag_format: "map",
    tag_on_create: true,
    tag_api: "inline",
    idempotency: "none",
  });
  expect(entry.observe, {
    bulk: true,
    selectors: ["by_ids", "by_owner"],
    tag_filter: "client",
    list_complete: true,
  });
});

Deno.test("compileEntry: declaration errors name the class and the field", () => {
  class NoCreate extends project.Resource {
    static override fields = { id: project.output("string", { identifier: true }) };
  }
  throws(() => project.compileEntry(NoCreate, "x"), /NoCreate: a project resource implements create/);
  class NoId extends project.Resource {
    static override fields = { name: project.input("string") };
    create(): project.Values {
      return {};
    }
  }
  throws(() => project.compileEntry(NoId, "x"), /NoId: declare the primary identifier/);
  class BadName extends project.Resource {
    static override fields = {
      Url: project.input("string"),
      id: project.output("string", { identifier: true }),
    };
    create(): project.Values {
      return {};
    }
  }
  throws(() => project.compileEntry(BadName, "x"), /BadName\.Url: a field name is snake_case/);
  class LooseTags extends project.Resource {
    static override fields = {
      labels: project.input("object", { tags: true }),
      id: project.output("string", { identifier: true }),
    };
    create(): project.Values {
      return {};
    }
  }
  throws(() => project.compileEntry(LooseTags, "x"), /LooseTags\.labels: tags needs ownership = "tags"/);
  class BadTimeouts extends project.Resource {
    static override fields = { id: project.output("string", { identifier: true }) };
    static override timeouts = { create: "10m" };
    create(): project.Values {
      return {};
    }
  }
  throws(() => project.compileEntry(BadTimeouts, "x"), /timeouts maps create, update, delete to ISO 8601/);
  class Twin extends project.Resource {
    static override fields = { id: project.output("string", { identifier: true }) };
    create(): project.Values {
      return {};
    }
  }
  const Other = { Twin: class Twin extends project.Resource {} }.Twin;
  throws(() => project.compileEntries([Twin, Other], "x"), /two resource types named "Twin"/);
});

Deno.test("isResourceClass: subclasses only, across copies of the module (by brand)", () => {
  expect(project.isResourceClass(Webhook), true);
  expect(project.isResourceClass(project.Resource), false);
  expect(project.isResourceClass(class Plain {}), false);
  expect(project.isResourceClass({}), false);
});
