import { readFileSync } from "node:fs";
import { route, review } from "./review.ts";
if (process.argv[2] === "webhook")
  console.log(
    JSON.stringify(route(JSON.parse(readFileSync(0, "utf8")), process.env)),
  );
else if (process.argv[2] === "review") console.log(await review(process.env));
else throw Error("Expected webhook or review");
