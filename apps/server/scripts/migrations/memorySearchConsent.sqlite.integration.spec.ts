import { readFile, readdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const migrationsRoot = join(import.meta.dirname, '..', '..', 'prisma', 'sqlite', 'migrations');
const consentMigration = '20261129090000_add_memory_search_consent';

describe('memory account consent migration', () => {
    it('defaults retained and old-writer accounts off while preserving identities, keys, grants and sessions', async () => {
        const db = new DatabaseSync(':memory:');
        try {
            const predecessors = (await readdir(migrationsRoot, { withFileTypes: true }))
                .filter((entry) => entry.isDirectory() && entry.name < consentMigration)
                .map((entry) => entry.name).sort();
            for (const migration of predecessors) {
                db.exec(await readFile(join(migrationsRoot, migration, 'migration.sql'), 'utf8'));
            }
            db.exec(`
                INSERT INTO "Account" ("id", "publicKey", "managedRole", "settings", "settingsVersion", "updatedAt")
                VALUES ('member', 'member-key', 'member', 'opaque-settings', 7, CURRENT_TIMESTAMP),
                       ('machine-account', 'machine-key', 'machine', NULL, 0, CURRENT_TIMESTAMP);
                INSERT INTO "Machine" ("id", "accountId", "managedIdentityAccountId", "metadata", "dataEncryptionKey", "updatedAt")
                VALUES ('machine', 'machine-account', 'machine-account', 'opaque-machine', X'010203', CURRENT_TIMESTAMP);
                INSERT INTO "MachineGrant" ("machineId", "accountId", "dataEncryptionKey", "updatedAt")
                VALUES ('machine', 'member', X'040506', CURRENT_TIMESTAMP);
                INSERT INTO "Session" ("id", "tag", "accountId", "machineId", "metadata", "dataEncryptionKey", "updatedAt")
                VALUES ('session', 'tag', 'machine-account', 'machine', 'opaque-session', X'070809', CURRENT_TIMESTAMP);
            `);
            const before = {
                accounts: db.prepare('SELECT * FROM "Account" ORDER BY "id"').all(),
                machines: db.prepare('SELECT * FROM "Machine"').all(),
                grants: db.prepare('SELECT * FROM "MachineGrant"').all(),
                sessions: db.prepare('SELECT * FROM "Session"').all(),
            };
            db.exec(await readFile(join(migrationsRoot, consentMigration, 'migration.sql'), 'utf8'));
            expect(db.prepare('SELECT * FROM "Account" ORDER BY "id"').all()).toEqual(
                before.accounts.map((account) => ({ ...account, memorySearchEnabled: 0, memorySearchRevision: 0 })),
            );
            expect(db.prepare('SELECT * FROM "Machine"').all()).toEqual(before.machines);
            expect(db.prepare('SELECT * FROM "MachineGrant"').all()).toEqual(before.grants);
            expect(db.prepare('SELECT * FROM "Session"').all()).toEqual(before.sessions);
            db.exec(`INSERT INTO "Account" ("id", "publicKey", "updatedAt") VALUES ('old-writer', 'old-writer-key', CURRENT_TIMESTAMP)`);
            expect(db.prepare('SELECT "memorySearchEnabled", "memorySearchRevision" FROM "Account" WHERE "id" = ?').get('old-writer'))
                .toMatchObject({ memorySearchEnabled: 0, memorySearchRevision: 0 });
        } finally {
            db.close();
        }
    });
});
