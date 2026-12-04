// The engine's refusals, kept apart from its database code: the routes load them in every mode, also with the fixtures,
// which never load the database driver.

/** A lock another writer holds right now: the request is answered "busy" and tried again later. */
export class CompetitiveLockBusyError extends Error {
  readonly resource: string;

  constructor(resource: string) {
    super(`The app lock ${resource} was not granted in time`);
    this.name = "CompetitiveLockBusyError";
    this.resource = resource;
  }
}

/** A manual report that cannot be stored, with futbot's message for the command's reply. */
export class ReportRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReportRefusedError";
  }
}

/** A rollback that cannot be done (wrong status, no changes, failed read-back), with futbot's message. */
export class RollbackRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RollbackRefusedError";
  }
}
