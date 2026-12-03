-- CreateTable
CREATE TABLE "bookings" (
    "id" SERIAL NOT NULL,
    "patient_name" TEXT NOT NULL,
    "booking_type" TEXT NOT NULL,
    "doctor_name" TEXT NOT NULL,
    "booking_date" TEXT NOT NULL,
    "doctor_age" INTEGER NOT NULL,
    "booking_time" TEXT NOT NULL,
    "patient_phone" TEXT NOT NULL,
    "doctor_id" TEXT NOT NULL,

    CONSTRAINT "bookings_pkey" PRIMARY KEY ("id")
);
