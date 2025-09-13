const Booking = require("../models/Booking");
const Trip = require("../models/Trip");
const crypto = require("crypto");
const qrcode = require("qrcode");
const { sendNotification } = require("./notificationController");
const { default: mongoose } = require("mongoose");

const Razorpay = require("razorpay");
const razorpayInstance = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

exports.createBooking = async (req, res) => {
  try {
    const { tripId, seatsBooked, seatType, pricePaid, travellers } = req.body;

    // Validate seatType
    const validSeatTypes = ["single", "couple", "group"];
    if (!validSeatTypes.includes(seatType)) {
      return res.status(400).json({ message: "Invalid seat type selected." });
    }

    // Validate travellers
    if (!travellers || !Array.isArray(travellers) || travellers.length !== seatsBooked) {
      return res.status(400).json({ message: "Traveller details must be provided for each seat." });
    }
    for (const t of travellers) {
      if (!t.name || t.name.trim() === "") {
        return res.status(400).json({ message: "Each traveller must have a name." });
      }
    }

    // Validate pricePaid
    if (typeof pricePaid !== "number" || pricePaid <= 0) {
      return res.status(400).json({ message: "Invalid pricePaid value." });
    }

    // Find trip
    const trip = await Trip.findById(tripId);
    if (!trip) return res.status(404).json({ message: "Trip not found" });

    if (trip.availableSeats < seatsBooked) {
      return res.status(400).json({ message: "Not enough seats available for booking" });
    }

    // Prepare QR code data
    const qrCodeData = crypto.randomUUID() + "-" + Date.now();
    const qrCodeExpiresAt = trip.startDate;

    // Deduct booked seats
    trip.availableSeats -= seatsBooked;
    await trip.save();

    // Create Booking
    const booking = new Booking({
      tripId,
      userId: req.user.id,
      seatType,
      qrCodeData,
      qrCodeExpiresAt,
      seatsBooked,
      pricePaid,
      travellers,
      paymentStatus: "pending",
      status: "active",
    });

    await booking.save();

    // Generate QR Code image
    const qrImage = await qrcode.toDataURL(qrCodeData);

    // Create Razorpay Order
    const options = {
      amount: Math.round(pricePaid * 100), // paise
      currency: "INR",
      receipt: `receipt_booking_${booking._id}`,
      payment_capture: 1,
    };

    const order = await razorpayInstance.orders.create(options);

    // Store paymentRef (Razorpay orderId)
    booking.paymentRef = order.id;
    await booking.save();

    res.status(201).json({
      message: "Booking created and payment initiated",
      booking: {
        _id: booking._id,
        tripId: booking.tripId,
        userId: booking.userId,
        seatType: booking.seatType,
        seatsBooked: booking.seatsBooked,
        paymentStatus: booking.paymentStatus,
        status: booking.status,
      },
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      qrImage,
    });
  } catch (error) {
    console.error("Create booking error:", error);
    res.status(500).json({ message: "Server error creating booking" });
  }
};

exports.updatePaymentStatus = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { paymentStatus, paymentRef } = req.body;

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    booking.paymentStatus = paymentStatus;
    if (paymentRef) booking.paymentRef = paymentRef;

    if (paymentStatus === "completed") booking.status = "active";

    await booking.save();

    res.json({ message: "Payment status updated", booking });
  } catch (err) {
    res.status(500).json({ message: "Failed to update payment", error: err.message });
  }
};

exports.getUserBookings = async (req, res) => {
  try {
    const { status, page = 1, limit = 10, startDate, endDate } = req.query;

    const pageNum = parseInt(page);
    const limitNum = parseInt(limit);

    if (isNaN(pageNum) || pageNum < 1 || isNaN(limitNum) || limitNum < 1) {
      return res.status(400).json({ message: "Invalid page or limit" });
    }

    let filter = { userId: req.user.id };

    if (status) {
      if (
        status !== "all" &&
        status !== "cancelled" &&
        !["active", "ongoing", "completed", "upcoming"].includes(status)
      ) {
        return res.status(400).json({ message: "Invalid status filter" });
      }
      if (status !== "all") filter.status = status === "cancelled" ? "cancelled" : status;
    } else {
      filter.status = { $ne: "cancelled" };
    }

    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) filter.createdAt.$lte = new Date(endDate);
    }

    const totalBookings = await Booking.countDocuments(filter);

    const bookings = await Booking.find(filter)
      .populate("tripId")
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .sort({ createdAt: -1 });

    res.json({
      page: pageNum,
      limit: limitNum,
      total: totalBookings,
      totalPages: Math.ceil(totalBookings / limitNum),
      bookings,
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ message: "Failed to fetch bookings" });
  }
};

exports.cancelBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId).populate("tripId");
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (
      booking.userId.toString() !== req.user.id &&
      req.user.role !== "admin" &&
      req.user.role !== "superadmin"
    )
      return res.status(403).json({ message: "Not authorized to cancel" });

    if (booking.status === "cancelled" || booking.paymentStatus === "cancelled")
      return res.status(400).json({ message: "Booking already cancelled" });

    const trip = await Trip.findById(booking.tripId._id);
    trip.availableSeats += booking.seatsBooked;
    await trip.save();

    booking.status = "cancelled";
    booking.paymentStatus = "cancelled";
    await booking.save();

    await sendNotification(
      booking.userId,
      "Booking Cancelled",
      `Your booking for trip "${trip.title.en || trip.title}" has been cancelled.`,
      `/booking/${booking._id}`
    );
    await sendNotification(
      trip.agentId,
      "Booking Cancelled",
      `A booking for your trip "${trip.title.en || trip.title}" was cancelled.`,
      `/trip/${trip._id}`
    );

    res.json({ message: "Booking cancelled successfully", booking });
  } catch (error) {
    console.error("Cancel booking error:", error);
    res.status(500).json({ message: "Server error cancelling booking" });
  }
};

exports.completeBooking = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    booking.status = "completed";
    await booking.save();

    res.json({ message: "Booking marked as completed", booking });
  } catch (error) {
    res.status(500).json({ message: "Failed to complete booking", error: error.message });
  }
};

exports.completeTrip = async (req, res) => {
  try {
    const trip = await Trip.findById(req.params.tripId);
    if (!trip) return res.status(404).json({ message: "Trip not found" });

    trip.status = "completed";
    await trip.save();

    res.json({ message: "Trip marked as completed", trip });
  } catch (error) {
    res.status(500).json({ message: "Failed to complete trip", error: error.message });
  }
};

exports.verifyBookingQR = async (req, res) => {
  try {
    const { qrCode } = req.body;

    const booking = await Booking.findOne({ qrCodeData: qrCode })
      .populate("tripId")
      .populate("userId", "name email");

    if (!booking) return res.status(404).json({ message: "Invalid QR code." });

    if (booking.qrCodeVerified)
      return res.status(400).json({ message: "QR already used." });

    if (new Date() > booking.qrCodeExpiresAt)
      return res.status(400).json({ message: "QR code expired." });

    if (booking.paymentStatus !== "completed" || booking.status !== "active")
      return res.status(400).json({ message: "Booking not active or unpaid." });

    booking.qrCodeVerified = true;
    await booking.save();

    res.json({
      message: "Check-in verified! (Booking validated and QR expired)",
      bookingId: booking._id,
      trip: booking.tripId,
      user: booking.userId,
      travellers: booking.travellers,
    });
  } catch (error) {
    console.error("QR Verification error:", error);
    res.status(500).json({ message: "Server error during verification." });
  }
};

exports.getUserBookingDetails = async (req, res) => {
  try {
    const userId = req.user.id;

    const bookings = await Booking.find({ userId })
      .populate({
        path: "tripId",
        populate: { path: "agentId", select: "name email avatar" },
      })
      .populate("userId", "name email");

    if (bookings.length === 0) {
      return res.status(404).json({ message: "No bookings found for this user." });
    }

    res.json({ bookings });
  } catch (error) {
    console.error("Error fetching user booking details:", error);
    res.status(500).json({ message: "Server error fetching bookings." });
  }
};

exports.getTripBookings = async (req, res) => {
  try {
    const bookings = await Booking.find({ tripId: req.params.tripId }).populate(
      "userId",
      "name email"
    );
    res.json(bookings);
  } catch (error) {
    res.status(500).json({ message: "Failed to fetch trip bookings" });
  }
};

exports.getAdminTripsWithBookingAndUserDetailsPaginated = async (req, res) => {
  try {
    const adminId = req.user.id;
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const totalTrips = await Trip.countDocuments({ agentId: adminId });

    const trips = await Trip.find({ agentId: adminId })
      .select("_id title availableSeats totalSeats")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const tripIds = trips.map((t) => t._id);

    const bookingsWithUsers = await Booking.aggregate([
      {
        $match: {
          tripId: { $in: tripIds.map((id) => new mongoose.Types.ObjectId(id)) },
        },
      },
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "_id",
          as: "userDetails",
        },
      },
      { $unwind: "$userDetails" },
      {
        $group: {
          _id: "$tripId",
          totalBookings: { $sum: 1 },
          totalSeatsBooked: { $sum: "$seatsBooked" },
          users: {
            $push: {
              userId: "$userDetails._id",
              name: "$userDetails.name",
              email: "$userDetails.email",
              phone: "$userDetails.phone",
              bookingId: "$_id",
              qrCodeVerified: "$qrCodeVerified",
              seatType: "$seatType",
              paymentStatus: "$paymentStatus",
              status: "$status",
              seatsBooked: "$seatsBooked",
            },
          },
        },
      },
    ]);

    const bookingsMap = {};
    bookingsWithUsers.forEach((b) => {
      bookingsMap[b._id.toString()] = b;
    });

    const response = trips.map((trip) => {
      const bookingInfo = bookingsMap[trip._id.toString()];
      return {
        tripId: trip._id,
        title: trip.title,
        availableSeats: trip.availableSeats,
        totalSeats: trip.totalSeats,
        totalBookings: bookingInfo?.totalBookings || 0,
        totalSeatsBooked: bookingInfo?.totalSeatsBooked || 0,
        users: bookingInfo?.users || [],
      };
    });

    res.json({
      totalTrips,
      page,
      limit,
      totalPages: Math.ceil(totalTrips / limit),
      trips: response,
    });
  } catch (error) {
    console.error("Error fetching paginated trips booking details:", error);
    res.status(500).json({ message: "Server error fetching bookings with pagination" });
  }
};

exports.previewBooking = async (req, res) => {
  try {
    const { tripId, seatsBooked, seatType, travellers } = req.body;

    const validSeatTypes = ["single", "couple", "group"];
    if (!validSeatTypes.includes(seatType)) {
      return res.status(400).json({ message: "Invalid seat type selected." });
    }

    if (!travellers || !Array.isArray(travellers) || travellers.length !== seatsBooked) {
      return res.status(400).json({ message: "Traveller details must match booked seats." });
    }
    for (const t of travellers) {
      if (!t.name || t.name.trim() === "") {
        return res.status(400).json({ message: "Each traveller must have a valid name." });
      }
    }

    const trip = await Trip.findById(tripId).populate("agentId", "name email");
    if (!trip) {
      return res.status(404).json({ message: "Trip not found" });
    }

    if (trip.availableSeats < seatsBooked) {
      return res.status(400).json({ message: "Not enough seats available for booking" });
    }

    const basePrice = trip.pricePerSeat || 0;
    const totalPrice = basePrice * seatsBooked;

    const preview = {
      tripId: trip._id,
      tripTitle: trip.title.en || trip.title,
      agent: trip.agentId,
      startDate: trip.startDate,
      availableSeats: trip.availableSeats,
      selectedSeats: seatsBooked,
      seatType,
      travellers,
      pricePerSeat: basePrice,
      totalPrice,
      note: "This is only a preview. Booking will be confirmed after payment.",
    };

    res.json({ message: "Booking preview generated", preview });
  } catch (error) {
    console.error("Booking preview error:", error);
    res.status(500).json({ message: "Server error generating preview" });
  }
};
