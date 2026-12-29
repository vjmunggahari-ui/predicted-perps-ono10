// Entry point: copies PREDICTED.json from /bot to /output byte for byte.
import { copyFileSync, mkdirSync } from "node:fs";
mkdirSync("/output", { recursive: true });
copyFileSync("/bot/PREDICTED.json", "/output/PREDICTED.json");
