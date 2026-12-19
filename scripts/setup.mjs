import { constants } from "node:fs";
import { copyFile } from "node:fs/promises";

for (const name of ["brain.md", "shadow-brain.md", "readings.md"]) {
  try {
    await copyFile(new URL("../examples/" + name, import.meta.url),
      new URL("../" + name, import.meta.url), constants.COPYFILE_EXCL);
    console.log("Created " + name);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    console.log("Keeping existing " + name);
  }
}
