process.env.DB_SKIP_STARTUP_CHECK = '1';

const db = require('../config/db');
const demoCourses = require('../config/learningDemoCourses');
const { seedPublishedCourses } = require('../services/learningCourseService');

seedPublishedCourses(demoCourses).then((added) => {
  console.log(`Learning demo courses published: ${added.length}. Already present: ${demoCourses.length - added.length}.`);
}).catch((error) => {
  console.error('Learning demo seed failed:', error.code || error.message);
  process.exitCode = 1;
}).finally(() => db.end());
