ALTER TABLE "Doctor"
  ADD COLUMN "specialty" TEXT NOT NULL DEFAULT '',
  ADD COLUMN "leave_dates" JSONB NOT NULL DEFAULT '[]'::jsonb;