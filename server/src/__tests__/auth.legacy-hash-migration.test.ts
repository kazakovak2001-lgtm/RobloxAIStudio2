/**
 * AUTH-LEGACY-HASH-001 — accounts created before the bcrypt migration carry an
 * unsalted SHA-256 digest. Logging in with the right password must prove it
 * once and replace the digest with a cost-12 bcrypt hash; a wrong password must
 * leave the stored digest untouched. New registrations never use the legacy
 * format.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AuthService } from "../platform/auth/AuthService";
import { InMemoryStorageProvider } from "../platform/storage/StorageProvider";

const COLLECTION = "auth_credentials";

interface Stored {
  email: string;
  passwordHash: string;
  userId: string;
}

async function seedLegacyAccount(
  email: string,
  password: string,
  userId: string,
): Promise<{
  auth: AuthService;
  storage: InMemoryStorageProvider;
  digest: string;
}> {
  const storage = new InMemoryStorageProvider();
  const auth = new AuthService(storage);
  expect(await auth.registerDurable(email, password, userId)).toBe(true);

  const digest = createHash("sha256").update(password).digest("hex");
  const current = storage.get<Stored>(COLLECTION, email);
  expect(current).not.toBeNull();
  storage.set<Stored>(COLLECTION, email, {
    ...(current as Stored),
    passwordHash: digest,
  });
  return { auth, storage, digest };
}

describe("AUTH-LEGACY-HASH-001 legacy SHA-256 migration", () => {
  it("registers new accounts with bcrypt, never the legacy digest", async () => {
    const storage = new InMemoryStorageProvider();
    const auth = new AuthService(storage);
    await auth.registerDurable("new@example.com", "password123", "u-new");

    const stored = storage.get<Stored>(COLLECTION, "new@example.com");
    expect(stored?.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(stored?.passwordHash).not.toMatch(/^[a-f0-9]{64}$/);
  });

  it("accepts the right password once and replaces the digest with bcrypt", async () => {
    const { auth, storage, digest } = await seedLegacyAccount(
      "legacy@example.com",
      "password123",
      "u-legacy",
    );
    expect(
      storage.get<Stored>(COLLECTION, "legacy@example.com")?.passwordHash,
    ).toBe(digest);

    await expect(
      auth.loginDurable("legacy@example.com", "password123", "u-legacy"),
    ).resolves.toMatchObject({ success: true });

    const migrated = storage.get<Stored>(COLLECTION, "legacy@example.com");
    expect(migrated?.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(migrated?.passwordHash).not.toBe(digest);

    // The second login goes through the bcrypt path and still verifies.
    await expect(
      auth.loginDurable("legacy@example.com", "password123", "u-legacy"),
    ).resolves.toMatchObject({ success: true });
    await expect(
      auth.loginDurable("legacy@example.com", "wrong-password", "u-legacy"),
    ).resolves.toMatchObject({ success: false });
  });

  it("rejects a wrong password and leaves the stored digest untouched", async () => {
    const { auth, storage, digest } = await seedLegacyAccount(
      "legacy-bad@example.com",
      "password123",
      "u-bad",
    );

    await expect(
      auth.loginDurable("legacy-bad@example.com", "not-the-password", "u-bad"),
    ).resolves.toMatchObject({ success: false, error: "Invalid credentials" });

    expect(
      storage.get<Stored>(COLLECTION, "legacy-bad@example.com")?.passwordHash,
    ).toBe(digest);
  });

  it("does not let another user id log in to a legacy account", async () => {
    const { auth, storage, digest } = await seedLegacyAccount(
      "legacy-owner@example.com",
      "password123",
      "u-owner",
    );

    await expect(
      auth.loginDurable("legacy-owner@example.com", "password123", "u-other"),
    ).resolves.toMatchObject({ success: false });

    expect(
      storage.get<Stored>(COLLECTION, "legacy-owner@example.com")?.passwordHash,
    ).toBe(digest);
  });
});
