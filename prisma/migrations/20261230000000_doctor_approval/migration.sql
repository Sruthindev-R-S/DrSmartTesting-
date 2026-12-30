BEGIN;
-- Preserve access for existing doctors. New registrations require approval.
ALTER TABLE "Doctor" ADD COLUMN "status" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Doctor" ALTER COLUMN "status" SET DEFAULT false;
CREATE TABLE "Administrator" (
  "id" SERIAL PRIMARY KEY,
  "email" TEXT NOT NULL UNIQUE,
  "password" TEXT NOT NULL
);
COMMIT;
