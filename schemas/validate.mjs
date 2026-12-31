import fs from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const root = path.resolve(import.meta.dirname, "..");
const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);

const pairs = [
  ["schemas/policy.schema.json", "examples/policy.json"],
  ["schemas/authorize-request.schema.json", "examples/authorize-request.json"],
  ["schemas/authorize-response.schema.json", "examples/authorize-response.json"],
  ["schemas/error.schema.json", "examples/error-refusal.json"],
  ["schemas/receipt.schema.json", "examples/receipt.json"]
];

let failed = 0;
for (const [schemaRel, exampleRel] of pairs) {
  const schema = JSON.parse(fs.readFileSync(path.join(root, schemaRel), "utf8"));
  const example = JSON.parse(fs.readFileSync(path.join(root, exampleRel), "utf8"));
  const validate = ajv.compile(schema);
  const ok = validate(example);
  if (!ok) {
    failed++;
    console.error(`FAIL ${exampleRel} against ${schemaRel}:`, validate.errors);
  } else {
    console.log(`PASS ${schemaRel} <- ${exampleRel}`);
  }
}

if (failed > 0) process.exit(1);
console.log(`All ${pairs.length} Draft 2020-12 schemas and examples validated.`);
