import { readFileSync } from "node:fs";
import { route, review } from "./review.ts";
if (process.argv[2] === "webhook")
  console.log(
    JSON.stringify(route(JSON.parse(readFileSync(0, "utf8")), process.env)),
  );
else if (process.argv[2] === "review") {
  const controller = new AbortController();
  process.once("SIGTERM", () => controller.abort());
  process.once("SIGINT", () => controller.abort());
  console.log(await review(process.env, fetch, controller.signal));
} else throw Error("Expected webhook or review");
