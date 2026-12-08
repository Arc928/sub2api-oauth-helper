export class ValueError extends Error {
  override name = "ValueError";
}

export class ConflictError extends Error {
  override name = "ConflictError";
}

export class MissingEntryError extends Error {
  override name = "MissingEntryError";

  constructor() {
    super("账号条目不存在");
  }
}
