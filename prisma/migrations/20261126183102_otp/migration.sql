-- CreateTable
CREATE TABLE "profile" (
    "id" SERIAL NOT NULL,
    "owner_email" TEXT NOT NULL,
    "profile_name" TEXT NOT NULL,
    "profile_age" INTEGER NOT NULL,
    "profile_phone" TEXT NOT NULL,

    CONSTRAINT "profile_pkey" PRIMARY KEY ("id")
);
