// Which Drive room belongs to which repository of an account on this Mac.
// No migration creates this table yet: today's engine has no shared Drives.
export const driveRoomsTable = `
  CREATE TABLE drive_rooms (
    account TEXT NOT NULL,
    repository TEXT NOT NULL,
    scope TEXT NOT NULL,
    project TEXT NOT NULL,
    organization TEXT NOT NULL,
    organization_name TEXT NOT NULL,
    project_name TEXT NOT NULL,
    shared INTEGER NOT NULL,
    drive TEXT NOT NULL,
    private_drive TEXT NOT NULL,
    origin TEXT NOT NULL,
    folder TEXT NOT NULL,
    private_folder TEXT NOT NULL,
    parent_key TEXT NOT NULL,
    last_used INTEGER NOT NULL,
    revoked INTEGER NOT NULL DEFAULT 0,
    chosen INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(account, repository, scope, project)
  ) WITHOUT ROWID;
`;
