import { promises as fs } from "node:fs";

// Classic deterministic script representing a human/scripted commit before AI enters the factory.
const updated = `export function greet(name = "world") {\n  return \`Hello, \${name}!\`;\n}\n`;
await fs.writeFile("src/greet.js", updated, "utf8");
console.log(`Applied deterministic patch for ${process.env.FACTORY_ISSUE_ID ?? "issue"}`);
