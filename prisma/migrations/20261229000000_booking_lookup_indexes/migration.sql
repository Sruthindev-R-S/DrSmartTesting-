CREATE INDEX "bookings_slot_token_idx" ON "bookings"("doctor_id", "booking_date", "booking_time", "token_number");
CREATE INDEX "bookings_patient_phone_id_idx" ON "bookings"("patient_phone", "id");
CREATE INDEX "bookings_booking_date_idx" ON "bookings"("booking_date");
