import adminRoutes from "./routes/admin.js";
import "dotenv/config";
import app from "./app.js";
import { ensureRazorpaySchema } from "./config/ensureSchema.js";
import registerRoutes from "./routes/dr.register.js";
import emailVerificationRoutes from "./routes/dr.emailverification.js";
import drLoginRoutes from "./routes/dr.login.js";
import drForgetPasswordRoutes from "./routes/dr.forgetpassword.js";
import drChangePasswordRoutes from "./routes/dr.changepassword.js";
import drProfileRoutes from "./routes/dr.profile.js";
import drLeaveRoutes from "./routes/dr.leave.js";
import drSubscriptionRoutes from "./routes/dr.subscription.js";
import guestBookingRoutes from "./routes/guest.booking.js";
import findDoctorRoutes from "./routes/find.doctor.js";
import userRoutes from "./routes/user.registration.js";
import userLoginRoutes from "./routes/user.login.js";
import userBookingRoutes from "./routes/booking.user.js";
import bookingFindRoutes from "./routes/booking.find.js";
import profileAddRoutes from "./routes/profile.add.js";
import findProfileRoutes from "./routes/find.profile.js";
import whatsappWebhookRoutes, { startWhatsAppSessionTimeoutWatcher } from "./routes/whatsapp.webhook.js";
import whatsappSendRoutes from "./routes/whatsapp.send.js";
import razorpayWebhookRoutes from "./routes/razorpay.webhook.js";

const PORT = process.env.PORT || 3000;

app.use("/admin", adminRoutes);
app.use("/dr", registerRoutes);
app.use("/dr", emailVerificationRoutes);
app.use("/dr", drLoginRoutes);
app.use("/dr", drForgetPasswordRoutes);
app.use("/dr", drChangePasswordRoutes);
app.use("/dr", drProfileRoutes);
app.use("/dr", drLeaveRoutes);
app.use("/dr", drSubscriptionRoutes);
//app.use("/guest", guestBookingRoutes);
//app.use("/", findDoctorRoutes);
// app.use("/user", userRoutes);
// app.use("/user", userLoginRoutes);
//app.use("/user", userBookingRoutes);
 app.use("/user", bookingFindRoutes);
// app.use("/user", profileAddRoutes);
// app.use("/user", findProfileRoutes);
app.use("/webhooks/whatsapp", whatsappWebhookRoutes);
app.use("/webhooks/razorpay", razorpayWebhookRoutes);
app.use("/", whatsappSendRoutes);


app.listen(PORT, () => {
  startWhatsAppSessionTimeoutWatcher();
  void ensureRazorpaySchema().catch((error: unknown) => {
    console.error("Failed to initialize Razorpay database schema:", error);
  });
  console.log(`Server running on port ${PORT}`);
});
