const express = require('express');
const router = express.Router();
const magnetController = require('../controllers/magnetController');
const apiController = require('../controllers/apiController');

router.get('/', magnetController.index);
router.get('/latest', magnetController.latest);
router.get('/statistics', magnetController.statistics);
router.get('/infohash', magnetController.infohash);
router.get('/search', magnetController.search);
router.get('/api/count', magnetController.count);

// JSON API (same semantics as the dsearch CLI)
router.get('/api', apiController.index);
router.get('/api/search', apiController.search);
router.get('/api/latest', apiController.latest);
router.get('/api/info/:infohash', apiController.info);
router.get('/api/stats', apiController.stats);

module.exports = router;
