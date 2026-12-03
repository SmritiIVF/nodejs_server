 const express = require('express');
const router = express.Router();
const {createLead } = require('../controllers/lead.controller.js');
const {createAppointment,getDashboardData} = require('../controllers/appointment.controller.js');
const { getLeadDashboard } = require("../controllers/lead.controller.js");
const { requireAuth } = require("../middleware/auth.middleware");


router.post('/create-lead', createLead);
// Both lists hold patients' names and numbers: signed-in admin only.
router.get('/lead-dashboard', requireAuth, getLeadDashboard);

// appointment routes
router.get('/appointment-data', requireAuth, getDashboardData);
router.post('/appointment', createAppointment);

module.exports = router;
