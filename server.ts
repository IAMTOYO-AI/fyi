import express from 'express';
import path from 'path';
import dotenv from 'dotenv';
import { MongoClient, Db } from 'mongodb';
import { createServer as createViteServer } from 'vite';

// Load environment variables
dotenv.config();

const app = express();
const PORT = 3000;

// Enable large JSON bodies for facial capture vectors
app.use(express.json({ limit: '20mb' }));

// MongoDB connection handling
let mongoClient: MongoClient | null = null;
let db: Db | null = null;
let connectionError: string | null = null;
let lastAttemptedUri: string | null = null;

async function getDB(): Promise<Db | null> {
  // Dynamically reload environment variables in case they were updated at runtime
  try {
    dotenv.config();
  } catch (e) {}

  const currentUri = process.env.MONGODB_URI;
  if (!currentUri) {
    connectionError = "MONGODB_URI environment variable is missing or empty. Please specify it in the AI Studio Settings (gear icon).";
    db = null;
    return null;
  }

  // If we already connected to this same URI, reuse it
  if (db && lastAttemptedUri === currentUri) {
    return db;
  }

  try {
    console.log('Attempting live link to MongoDB Cloud Database...');
    connectionError = null;

    if (mongoClient) {
      try {
        await mongoClient.close();
      } catch (e) {}
    }

    // Set short network timeouts to avoid thread freezes in case of offline/firewall blocks
    mongoClient = new MongoClient(currentUri, {
      serverSelectionTimeoutMS: 5000,
      connectTimeoutMS: 5000,
    });

    await mongoClient.connect();
    db = mongoClient.db();
    lastAttemptedUri = currentUri;
    console.log('✅ Connected beautifully to MongoDB!');
    return db;
  } catch (error: any) {
    const errorMsg = error?.message || String(error);
    console.error('⚠️ Failed to connect to MongoDB. Falling back to clean memory database. Error:', errorMsg);
    connectionError = errorMsg;
    db = null;
    return null;
  }
}

// In-Memory fallback database for when MongoDB URL is not provided
let localStudents: any[] = [];
let localAttendance: any[] = [];
let localAdmins: any[] = [
  { username: 'admin', passwordKey: 'password' }
];

// --- API ENDPOINTS ---

// GET unified database payload
app.get('/api/data', async (req, res) => {
  try {
    const activeDB = await getDB();
    if (activeDB) {
      const students = await activeDB.collection('students').find({}).toArray();
      const attendance = await activeDB.collection('attendance').find({}).sort({ date: -1, time: -1 }).toArray();
      const admins = await activeDB.collection('admins').find({}).toArray();

      let finalAdmins = admins.map(({ _id, ...rest }) => rest);
      if (finalAdmins.length === 0) {
        const defaultAdmin = { username: 'admin', passwordKey: 'password' };
        await activeDB.collection('admins').insertOne(defaultAdmin);
        finalAdmins = [defaultAdmin];
      }

      const cleanStudents = students.map(({ _id, ...rest }) => rest);
      const cleanAttendance = attendance.map(({ _id, ...rest }) => rest);

      res.json({
        success: true,
        students: cleanStudents,
        attendance: cleanAttendance,
        admins: finalAdmins,
        mongoConnected: true,
        usingMemory: false
      });
    } else {
      res.json({
        success: true,
        students: localStudents,
        attendance: localAttendance,
        admins: localAdmins,
        mongoConnected: false,
        usingMemory: true
      });
    }
  } catch (error) {
    console.error('Error fetching unified dataset:', error);
    res.status(500).json({ success: false, error: 'Database synchronization failed' });
  }
});

// Check database connection status
app.get('/api/db-status', async (req, res) => {
  const activeDB = await getDB();
  const currentUri = process.env.MONGODB_URI;
  res.json({
    connected: activeDB !== null,
    provider: activeDB !== null ? 'MongoDB' : 'In-Memory Server Fallback',
    hasUri: !!currentUri,
    error: connectionError,
    uriMasked: currentUri 
      ? currentUri.replace(/:([^@]+)@/, ':******@') 
      : null
  });
});

// GET all students
app.get('/api/students', async (req, res) => {
  try {
    const activeDB = await getDB();
    if (activeDB) {
      const students = await activeDB.collection('students').find({}).toArray();
      // Map out MongoDB _id and return clean objects
      const cleanStudents = students.map(({ _id, ...rest }) => rest);
      res.json(cleanStudents);
    } else {
      res.json(localStudents);
    }
  } catch (error) {
    console.error('Error fetching students:', error);
    res.status(500).json({ error: 'Failed to retrieve students' });
  }
});

// POST register student
app.post('/api/students', async (req, res) => {
  try {
    const student = req.body;
    if (!student || !student.studentId) {
      res.status(400).json({ error: 'Invalid student schema' });
      return;
    }
    const studentIdNormalized = student.studentId.trim().toUpperCase();

    const activeDB = await getDB();
    if (activeDB) {
      // Check duplicate
      const duplicate = await activeDB.collection('students').findOne({
        studentId: { $regex: new RegExp(`^${studentIdNormalized}$`, 'i') }
      });
      if (duplicate) {
        res.status(400).json({ error: 'Matriculation number already registered' });
        return;
      }
      await activeDB.collection('students').insertOne(student);
      res.status(201).json({ success: true, student });
    } else {
      const exists = localStudents.some(
        s => s.studentId.toLowerCase() === studentIdNormalized.toLowerCase()
      );
      if (exists) {
        res.status(400).json({ error: 'Matriculation number already registered in local memory' });
        return;
      }
      localStudents.push(student);
      res.status(201).json({ success: true, student });
    }
  } catch (error) {
    console.error('Error adding student:', error);
    res.status(500).json({ error: 'Failed to write student data' });
  }
});

// DELETE standard student
app.delete('/api/students/:id', async (req, res) => {
  try {
    const studentIdToDelete = req.params.id;
    const activeDB = await getDB();
    if (activeDB) {
      await activeDB.collection('students').deleteOne({ id: studentIdToDelete });
      res.json({ success: true });
    } else {
      localStudents = localStudents.filter(s => s.id !== studentIdToDelete);
      res.json({ success: true });
    }
  } catch (error) {
    console.error('Error deleting student:', error);
    res.status(500).json({ error: 'Failed to delete student' });
  }
});

// POST clear all students
app.post('/api/students/clear', async (req, res) => {
  try {
    const activeDB = await getDB();
    if (activeDB) {
      await activeDB.collection('students').deleteMany({});
      res.json({ success: true });
    } else {
      localStudents = [];
      res.json({ success: true });
    }
  } catch (error) {
    console.error('Error clearing students:', error);
    res.status(500).json({ error: 'Error clearing students' });
  }
});

// GET all attendance logs
app.get('/api/attendance', async (req, res) => {
  try {
    const activeDB = await getDB();
    if (activeDB) {
      const records = await activeDB.collection('attendance').find({}).sort({ date: -1, time: -1 }).toArray();
      const cleanRecords = records.map(({ _id, ...rest }) => rest);
      res.json(cleanRecords);
    } else {
      res.json(localAttendance);
    }
  } catch (error) {
    console.error('Error fetching attendance logs:', error);
    res.status(500).json({ error: 'Failed to retrieve logs' });
  }
});

// POST add attendance record
app.post('/api/attendance', async (req, res) => {
  try {
    const record = req.body;
    if (!record || !record.studentId) {
      res.status(400).json({ error: 'Invalid attendance schema' });
      return;
    }

    const activeDB = await getDB();
    if (activeDB) {
      // Check duplicate for the same date/day to prevent duplicate submit spam
      const isDuplicate = await activeDB.collection('attendance').findOne({
        studentId: record.studentId,
        date: record.date
      });
      if (isDuplicate) {
        res.json({ success: true, info: 'Attendance already recorded for today' });
        return;
      }
      await activeDB.collection('attendance').insertOne(record);
      res.status(201).json({ success: true, record });
    } else {
      const isDuplicate = localAttendance.some(
        r => r.studentId === record.studentId && r.date === record.date
      );
      if (isDuplicate) {
        res.json({ success: true, info: 'Attendance already recorded today in memory' });
        return;
      }
      localAttendance.unshift(record);
      res.status(201).json({ success: true, record });
    }
  } catch (error) {
    console.error('Error logging attendance:', error);
    res.status(500).json({ error: 'Failed to log attendance' });
  }
});

// POST clear all attendance records
app.post('/api/attendance/clear', async (req, res) => {
  try {
    const activeDB = await getDB();
    if (activeDB) {
      await activeDB.collection('attendance').deleteMany({});
      res.json({ success: true });
    } else {
      localAttendance = [];
      res.json({ success: true });
    }
  } catch (error) {
    console.error('Error clearing attendance:', error);
    res.status(500).json({ error: 'Error clearing logs' });
  }
});

// GET admins
app.get('/api/admins', async (req, res) => {
  try {
    const activeDB = await getDB();
    if (activeDB) {
      const admins = await activeDB.collection('admins').find({}).toArray();
      if (admins.length === 0) {
        // Seed default
        const defaultAdmin = { username: 'admin', passwordKey: 'password' };
        await activeDB.collection('admins').insertOne(defaultAdmin);
        res.json([defaultAdmin]);
      } else {
        const cleanAdmins = admins.map(({ _id, ...rest }) => rest);
        res.json(cleanAdmins);
      }
    } else {
      res.json(localAdmins);
    }
  } catch (error) {
    console.error('Error fetching admins:', error);
    res.status(500).json({ error: 'Error fetching admins' });
  }
});

// POST register admin
app.post('/api/admins', async (req, res) => {
  try {
    const { username, passwordKey } = req.body;
    if (!username || !passwordKey) {
      res.status(400).json({ error: 'Missing required credentials' });
      return;
    }
    const usernameNorm = username.trim().toLowerCase();

    const activeDB = await getDB();
    if (activeDB) {
      const duplicate = await activeDB.collection('admins').findOne({
        username: { $regex: new RegExp(`^${usernameNorm}$`, 'i') }
      });
      if (duplicate) {
        res.status(400).json({ error: 'Administrator username already exists' });
        return;
      }
      const newAdmin = { username: username.trim(), passwordKey };
      await activeDB.collection('admins').insertOne(newAdmin);
      res.status(201).json({ success: true, admin: newAdmin });
    } else {
      const duplicate = localAdmins.some(
        a => a.username.toLowerCase() === usernameNorm
      );
      if (duplicate) {
        res.status(400).json({ error: 'Administrator username already exists' });
        return;
      }
      const newAdmin = { username: username.trim(), passwordKey };
      localAdmins.push(newAdmin);
      res.status(201).json({ success: true, admin: newAdmin });
    }
  } catch (error) {
    console.error('Error adding administrator account:', error);
    res.status(500).json({ error: 'Error adding administrator account' });
  }
});

// Start server and mount Vite
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Express server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
