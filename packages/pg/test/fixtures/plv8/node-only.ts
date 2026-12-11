import * as fs from "node:fs";

export default () => String(fs.existsSync("/"));
