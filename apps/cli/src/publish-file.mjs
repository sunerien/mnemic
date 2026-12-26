// Private child of the tool registry. A separate cwd pins the destination directory
// for every relative syscall without changing the terminal process's cwd.
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

const { name, parent, directory, previous, content } = JSON.parse(readFileSync(0, "utf8"));
const stat = (path) => lstatSync(path, { bigint: true });
const here = stat(".");
if (
  name !== basename(name) ||
  !name ||
  name === "." ||
  name === ".." ||
  realpathSync(".") !== parent ||
  [here.dev, here.ino].join(":") !== directory
)
  throw Error("changed directory");

const temp = ".mnemic-" + randomUUID() + ".tmp";
const fd = openSync(
  temp,
  constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
  0o600,
);
let published = false;
try {
  try {
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    if (previous !== null) {
      const original = openSync(
        name,
        constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const old = fstatSync(original, { bigint: true });
        if (
          !old.isFile() ||
          old.nlink !== 1n ||
          [old.dev, old.ino, old.size, old.mtimeNs, old.ctimeNs].join(":") !== previous
        )
          throw Error("changed file");
        fchmodSync(fd, Number(old.mode & 0o777n));
      } finally {
        closeSync(original);
      }
    }
    const prepared = fstatSync(fd, { bigint: true }),
      source = stat(temp);
    if (prepared.nlink !== 1n || source.ino !== prepared.ino || source.dev !== prepared.dev)
      throw Error("changed staging file");
  } finally {
    closeSync(fd);
  }
  if (previous === null)
    linkSync(temp, name); // exclusive publication, including dangling links
  else {
    const old = stat(name);
    if (
      !old.isFile() ||
      old.nlink !== 1n ||
      [old.dev, old.ino, old.size, old.mtimeNs, old.ctimeNs].join(":") !== previous
    )
      throw Error("changed target");
    renameSync(temp, name);
    published = true;
  }
} finally {
  if (!published) unlinkSync(temp);
}
