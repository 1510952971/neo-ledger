import { nodeD1 } from "../db/node-d1";

const env = Object.assign(Object.create(null) as Record<string, unknown>, process.env, {
  DB: nodeD1,
});

export { env };
