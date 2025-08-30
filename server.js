// Only load dotenv in development
if (process.env.NODE_ENV !== 'production') {
  require('dotenv').config();
}

const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const OpenAI = require('openai');
const multer = require('multer');
const path = require('path');

// Add debugging to see what's being loaded
console.log('Starting server...');
console.log('Environment check:');
console.log('NODE_ENV:', process.env.NODE_ENV);
console.log('SUPABASE_URL exists:', !!process.env.SUPABASE_URL);
console.log('SUPABASE_ANON_KEY exists:', !!process.env.SUPABASE_ANON_KEY);
console.log('OPENAI_API_KEY exists:', !!process.env.OPENAI_API_KEY);

// Get environment variables
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
const openaiKey = process.env.OPENAI_API_KEY;

// Check if variables are loaded
if (!supabaseUrl || !supabaseKey) {
  console.error('Missing required environment variables:');
  console.error('SUPABASE_URL:', supabaseUrl ? 'Set' : 'Missing');
  console.error('SUPABASE_ANON_KEY:', supabaseKey ? 'Set (length: ' + supabaseKey.length + ')' : 'Missing');
  console.error('Please check your environment variables in Render');
  process.exit(1);
}

// Initialize services
console.log('Initializing Supabase...');
const supabase = createClient(supabaseUrl, supabaseKey);

console.log('Initializing OpenAI...');
const openai = new OpenAI({
  apiKey: openaiKey
});

// Initialize Express
const app = express();
const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());

// Configure multer for file uploads
const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ 
    status: 'ok', 
    message: 'Resume Hub API is running',
    timestamp: new Date().toISOString()
  });
});

// Test database connection
app.get('/api/test-db', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('documents')
      .select('count')
      .limit(1);
    
    if (error) throw error;
    
    res.json({ 
      status: 'connected', 
      message: 'Database connection successful' 
    });
  } catch (error) {
    console.error('Database test failed:', error);
    res.status(500).json({ 
      status: 'error', 
      message: 'Database connection failed',
      error: error.message 
    });
  }
});

// Document upload endpoint
app.post('/api/documents/upload', upload.single('file'), async (req, res) => {
  try {
    const { userId } = req.body;
    const file = req.file;

    if (!file || !userId) {
      return res.status(400).json({ 
        error: 'File and userId are required' 
      });
    }

    // Store file metadata in database
    const { data, error } = await supabase
      .from('documents')
      .insert({
        user_id: userId,
        name: file.originalname,
        type: 'resume',
        content: file.buffer.toString('base64'),
        status: 'processing',
        created_at: new Date().toISOString()
      })
      .select()
      .single();

    if (error) throw error;

    // Process with OpenAI
    const analysis = await analyzeDocument(file.buffer.toString());
    
    // Update document with analysis
    const { error: updateError } = await supabase
      .from('documents')
      .update({
        analysis: analysis,
        status: 'processed'
      })
      .eq('id', data.id);

    if (updateError) throw updateError;

    res.json({ 
      success: true, 
      document: { ...data, analysis } 
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ 
      error: 'Failed to upload document',
      details: error.message 
    });
  }
});

// Get all documents for a user
app.get('/api/documents', async (req, res) => {
  try {
    const { userId } = req.query;
    
    if (!userId) {
      return res.status(400).json({ 
        error: 'userId is required' 
      });
    }

    const { data, error } = await supabase
      .from('documents')
      .select('*')
      .eq('user_id', userId)
      .order('created_at', { ascending: false });

    if (error) throw error;

    res.json({ documents: data });
  } catch (error) {
    console.error('Fetch error:', error);
    res.status(500).json({ 
      error: 'Failed to fetch documents',
      details: error.message 
    });
  }
});

// Delete document
app.delete('/api/documents/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const { error } = await supabase
      .from('documents')
      .delete()
      .eq('id', id);

    if (error) throw error;

    res.json({ success: true });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ 
      error: 'Failed to delete document',
      details: error.message 
    });
  }
});

// Thank you letter generation
app.post('/api/thank-you/generate', async (req, res) => {
  try {
    const { resumeId, jobDescription, interviewNotes, companyValues } = req.body;

    // Get resume content
    const { data: resume, error } = await supabase
      .from('documents')
      .select('content, analysis')
      .eq('id', resumeId)
      .single();

    if (error) throw error;

    // Generate letter with OpenAI
    const prompt = `Generate a professional thank you letter for a job interview based on:
    Resume: ${resume.analysis}
    Job Description: ${jobDescription}
    Interview Notes: ${interviewNotes || 'None provided'}
    Company Values: ${companyValues || 'None provided'}
    
    Make it personal, reference specific points from the interview, and align with the company culture.`;

    const completion = await openai.chat.completions.create({
      model: "gpt-3.5-turbo",
      messages: [{ role: "user", content: prompt }],
      max_tokens: 800
    });

    const letterContent = completion.choices[0].message.content;

    res.json({ 
      success: true, 
      content: letterContent 
    });
  } catch (error) {
    console.error('Generation error:', error);
    res.status(500).json({ 
      error: 'Failed to generate letter',
      details: error.message 
    });
  }
});

// Helper function to analyze document with OpenAI
async function analyzeDocument(content) {
  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-3.5-turbo",
      messages: [{
        role: "user",
        content: `Analyze this resume and extract key information including skills, experience, education, and achievements: ${content}`
      }],
      max_tokens: 500
    });

    return completion.choices[0].message.content;
  } catch (error) {
    console.error('Analysis error:', error);
    return null;
  }
}

// Start server
app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log('Ready to accept requests!');
});
