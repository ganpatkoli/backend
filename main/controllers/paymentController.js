const crypto = require("crypto");
const Booking = require("../models/Booking");
const Transaction = require("../models/Transaction");
const { sendNotification } = require("./notificationController");

exports.razorpayWebhook = async (req, res) => {
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  const signature = req.headers["x-razorpay-signature"];
  const payload = JSON.stringify(req.body);

  const expectedSignature = crypto
    .createHmac("sha256", webhookSecret)
    .update(payload)
    .digest("hex");

  if (signature !== expectedSignature) {
    console.log("Razorpay webhook signature mismatch");
    return res.status(400).send("Invalid signature");
  }

  const event = req.body;

  try {
    switch (event.event) {
      case "payment.captured":
        const payment = event.payload.payment.entity;
        const booking = await Booking.findOne({ paymentRef: payment.id });
        if (!booking) {
          console.log("Booking not found for payment:", payment.id);
          break;
        }

        booking.paymentStatus = "completed";
        booking.status = "active";
        await booking.save();

        // Create transaction record
        const txn = new Transaction({
          bookingId: booking._id,
          userId: booking.userId,
          tripId: booking.tripId,
          amount: payment.amount / 100, // Convert paisa to rupees
          paymentRef: payment.id,
          status: "success",
          method: payment.method || "razorpay",
          remarks: "Payment captured via webhook",
        });
        await txn.save();

        await sendNotification(
          booking.userId,
          "Payment Successful",
          `Your booking for trip "${booking.tripId}" is confirmed!`,
          `/booking/${booking._id}`
        );
        break;

      case "payment.failed":
        const failedPayment = event.payload.payment.entity;
        const failedBooking = await Booking.findOne({ paymentRef: failedPayment.id });
        if (failedBooking) {
          failedBooking.paymentStatus = "cancelled";
          failedBooking.status = "cancelled";
          await failedBooking.save();

          // Update or create failed transaction
          await Transaction.findOneAndUpdate(
            { paymentRef: failedPayment.id },
            {
              status: "failed",
              remarks: "Payment failed via webhook",
            },
            { upsert: true }
          );

          await sendNotification(
            failedBooking.userId,
            "Payment Failed",
            "Your booking payment failed. Please try again.",
            `/booking/${failedBooking._id}`
          );
        }
        break;

      // अन्य webhook event हैंडल करें

      default:
        console.log(`Unhandled Razorpay event: ${event.event}`);
    }

    res.json({ status: "ok" });
  } catch (err) {
    console.error("Error processing Razorpay webhook:", err);
    res.status(500).json({ error: "Internal Server Error" });
  }
};



// exports.completePayment = async (req, res) => {
//   try {
//     const { bookingId, paymentId, amount } = req.body;

//     const booking = await Booking.findById(bookingId);
//     if (!booking) return res.status(404).json({ message: "Booking not found" });

//     // paymentId (Razorpay Payment ID) को paymentRef में सेट करें ताकि वेबहुक में मिल जाए
//     booking.paymentRef = paymentId;
//     booking.pricePaid = amount;
//     booking.paymentStatus = "pending"; // Payment webhook तक pending रखें
//     await booking.save();

//     res.json({ message: "Payment initiation successful", booking });
//   } catch (error) {
//     res.status(500).json({ message: "Internal error", error: error.message });
//   }
// };
