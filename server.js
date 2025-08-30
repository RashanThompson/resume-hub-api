require('dotenv').config();
// Resume Hub API Server
// Save as: server.js or api/resume-hub.js

const express = require('express');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const OpenAI = require('openai');
const cors = require('cors');

const app = express();
app.use(express.json());
app.use(cors());

const upload = multer({ 
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 } // 5MB limit
});

// Initialize clients
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const openai = new OpenAI({ 
  apiKey: process.env.OPENAI_API_KEY 
});

// ============================================
// DOCUMENT UPLOAD & PARSING
// ============================================

app.post('/api/documents/upload', upload.single('file'), async (req, res) => {
  try {
    const { userId, documentType, documentName, targetRole } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: 'No file provided' });
    }

    // Upload original to Supabase Storage
    const fileName = `${userId}/${Date.now()}_${file.originalname}`;
    const { data: uploadData, error: uploadError } = await supabase.storage
      .from('documents')
      .upload(fileName, file.buffer, {
        contentType: file.mimetype
      });

    if (uploadError) throw uploadError;

    // Parse document based on type
    let extractedText = '';
    let parsedData = {};

    if (file.mimetype === 'application/pdf') {
      const pdfData = await pdfParse(file.buffer);
      extractedText = pdfData.text;
      parsedData = parseResumeStructure(pdfData.text);
    } else if (file.mimetype.includes('word') || file.mimetype.includes('document')) {
      const result = await mammoth.extractRawText({ buffer: file.buffer });
      extractedText = result.value;
      parsedData = parseResumeStructure(result.value);
    } else {
      extractedText = file.buffer.toString('utf-8');
      parsedData = parseResumeStructure(extractedText);
    }

    // Create document record
    const { data: document, error: dbError } = await supabase
      .from('documents')
      .insert({
        user_id: userId,
        type: documentType,
        name: documentName,
        target_role: targetRole,
        file_url: uploadData.path,
        extracted_text: extractedText,
        parsed_data: parsedData,
        status: 'complete'
      })
      .select()
      .single();

    if (dbError) throw dbError;

    // Trigger initial analysis
    const analysis = await analyzeDocument(document.id, extractedText, parsedData, userId);

    res.json({
      success: true,
      document: { ...document, analysis }
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// DOCUMENT ANALYSIS
// ============================================

async function analyzeDocument(documentId, text, parsedData, userId) {
  try {
    const analysisPrompt = `
      Analyze this resume and provide structured feedback in JSON format:
      
      Resume text:
      ${text}
      
      Return a JSON object with these exact fields:
      {
        "score": (number 0-100),
        "powerWords": (number count),
        "actionVerbs": (number count),
        "actionVerbsList": (array of action verbs found),
        "missingKeywords": (array of common industry keywords that are missing),
        "improvements": (array of objects with "category", "issue", and "suggestion" fields),
        "skills": (array of extracted skills),
        "quantifiedAchievements": (number count),
        "strengths": (array of 3 positive aspects),
        "topPriorities": (array of top 3 things to improve)
      }
    `;

    const completion = await openai.chat.completions.create({
      model: "gpt-3.5-turbo",
      messages: [
        {
          role: "system",
          content: "You are a professional resume analyst. Always return valid JSON."
        },
        {
          role: "user",
          content: analysisPrompt
        }
      ],
      temperature: 0.3,
      response_format: { type: "json_object" }
    });

    const analysis = JSON.parse(completion.choices[0].message.content);

    // Update document with analysis
    await supabase
      .from('documents')
      .update({
        score: analysis.score,
        analysis_results: analysis
      })
      .eq('id', documentId);

    // Award gamification points
    await awardPoints(userId, 'document_analyzed', 10);

    return analysis;
  } catch (error) {
    console.error('Analysis error:', error);
    throw error;
  }
}

// ============================================
// JOB MATCH ANALYSIS
// ============================================

app.post('/api/documents/:id/match-job', async (req, res) => {
  try {
    const { id } = req.params;
    const { jobDescription, userId } = req.body;

    // Check if user has analyses remaining
    const canAnalyze = await checkAnalysisLimit(userId);
    if (!canAnalyze) {
      return res.status(403).json({ 
        error: 'Analysis limit reached. Please upgrade to premium.',
        upgradeRequired: true
      });
    }

    // Get document
    const { data: document, error: docError } = await supabase
      .from('documents')
      .select('*')
      .eq('id', id)
      .single();

    if (docError) throw docError;

    // Use GPT-4 for job matching
    const matchPrompt = `
      Compare this resume with the job description and provide detailed matching analysis.
      
      Resume:
      ${document.extracted_text}
      
      Job Description:
      ${jobDescription}
      
      Return a JSON object with:
      {
        "matchScore": (number 0-100),
        "matchedKeywords": (array of matched keywords),
        "missingKeywords": (array of missing but required keywords),
        "skillGaps": (array of objects with "skill", "currentLevel", "requiredLevel"),
        "suggestions": (array of specific improvements to increase match),
        "estimatedScoreAfterImprovements": (number),
        "topMatchingPoints": (array of your strongest matches),
        "criticalGaps": (array of most important gaps to address)
      }
    `;

    const completion = await openai.chat.completions.create({
      model: "gpt-4",
      messages: [
        {
          role: "system",
          content: "You are an expert ATS and job matching analyst. Return valid JSON only."
        },
        {
          role: "user",
          content: matchPrompt
        }
      ],
      temperature: 0.2,
      response_format: { type: "json_object" }
    });

    const matchAnalysis = JSON.parse(completion.choices[0].message.content);

    // Save analysis history
    await supabase
      .from('analysis_history')
      .insert({
        document_id: id,
        user_id: userId,
        analysis_type: 'job_match',
        job_description: jobDescription,
        results: matchAnalysis,
        score: matchAnalysis.matchScore
      });

    // Track skill gaps
    for (const gap of matchAnalysis.skillGaps || []) {
      await supabase
        .from('skill_gaps')
        .upsert({
          user_id: userId,
          skill_name: gap.skill,
          current_level: gap.currentLevel || 'none',
          target_level: gap.requiredLevel,
          identified_from: id
        });
    }

    // Increment analysis count
    await incrementAnalysisCount(userId);
    
    // Award points
    await awardPoints(userId, 'job_match_completed', 15);

    res.json({
      success: true,
      analysis: matchAnalysis
    });
  } catch (error) {
    console.error('Job match error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// THANK YOU LETTER GENERATOR
// ============================================

app.post('/api/generate/thank-you', async (req, res) => {
  try {
    const { interviewData, userId } = req.body;

    const generatorPrompt = `
      Generate a professional thank you letter based on this interview information:
      
      Interviewer: ${interviewData.interviewerName}
      Company: ${interviewData.companyName}
      Position: ${interviewData.position}
      Interview Type: ${interviewData.interviewType}
      Interview Tone: ${interviewData.interviewTone}
      Topics Discussed: ${interviewData.keyTopics}
      Questions Asked: ${interviewData.questionsAsked}
      Performance: ${interviewData.performanceRating}
      Challenges: ${interviewData.challenges || 'None'}
      Next Steps: ${interviewData.nextSteps || 'Not discussed'}
      
      Create a personalized thank you letter and return JSON with:
      {
        "subject": (email subject line),
        "body": (the complete thank you letter),
        "tone": (detected tone of the letter),
        "keyPoints": (array of main points covered),
        "personalizedElements": (array of personalized touches included)
      }
      
      Make the letter warm but professional, reference specific conversation points,
      and address any concerns if mentioned.
    `;

    const completion = await openai.chat.completions.create({
      model: "gpt-4",
      messages: [
        {
          role: "system",
          content: "You are an expert at writing personalized, effective thank you letters that leave a lasting positive impression."
        },
        {
          role: "user",
          content: generatorPrompt
        }
      ],
      temperature: 0.7,
      response_format: { type: "json_object" }
    });

    const thankYouLetter = JSON.parse(completion.choices[0].message.content);

    // Save template
    await supabase
      .from('thank_you_templates')
      .insert({
        user_id: userId,
        interview_data: interviewData,
        generated_content: thankYouLetter.body
      });

    // Award points
    await awardPoints(userId, 'thank_you_generated', 20);

    res.json({
      success: true,
      letter: thankYouLetter
    });
  } catch (error) {
    console.error('Thank you generator error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// JOURNEY PARTNERS (COLLABORATION)
// ============================================

app.post('/api/documents/:id/share', async (req, res) => {
  try {
    const { id } = req.params;
    const { partnerEmail, permissionLevel, userId } = req.body;

    // Find partner user by email
    const { data: userData, error: userError } = await supabase
      .from('user_profiles')
      .select('id')
      .eq('email', partnerEmail)
      .single();

    if (userError || !userData) {
      return res.status(404).json({ 
        error: 'Partner not found. They need to create an account first.' 
      });
    }

    // Create journey partner relationship
    const { data, error } = await supabase
      .from('journey_partners')
      .insert({
        document_id: id,
        partner_user_id: userData.id,
        permission_level: permissionLevel,
        invited_by: userId,
        accepted_at: new Date()
      });

    if (error) throw error;

    // Award points for collaboration
    await awardPoints(userId, 'shared_document', 5);

    res.json({
      success: true,
      message: 'Document shared successfully'
    });
  } catch (error) {
    console.error('Share error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// CAREER JOURNEY INTEGRATION
// ============================================

app.get('/api/users/:userId/resume-summary', async (req, res) => {
  try {
    const { userId } = req.params;

    // Get latest resume
    const { data: resume, error: resumeError } = await supabase
      .from('documents')
      .select('*')
      .eq('user_id', userId)
      .eq('type', 'resume')
      .order('updated_at', { ascending: false })
      .limit(1)
      .single();

    if (resumeError || !resume) {
      return res.json({ hasResume: false });
    }

    // Get skill gaps
    const { data: skillGaps } = await supabase
      .from('skill_gaps')
      .select('*')
      .eq('user_id', userId)
      .eq('added_to_journey', false);

    // Get user progress
    const { data: userProfile } = await supabase
      .from('user_profiles')
      .select('gamification_points, current_streak, achievements')
      .eq('id', userId)
      .single();

    res.json({
      hasResume: true,
      score: resume.score,
      analysis: resume.analysis_results,
      skillGaps: skillGaps || [],
      lastUpdated: resume.updated_at,
      gamification: {
        points: userProfile?.gamification_points || 0,
        streak: userProfile?.current_streak || 0,
        achievementCount: userProfile?.achievements?.length || 0
      }
    });
  } catch (error) {
    console.error('Resume summary error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// GAMIFICATION HELPERS
// ============================================

async function awardPoints(userId, achievementType, points) {
  try {
    const { data: user } = await supabase
      .from('user_profiles')
      .select('gamification_points, achievements, current_streak, last_activity_date')
      .eq('id', userId)
      .single();

    if (!user) return;

    const today = new Date().toISOString().split('T')[0];
    const lastActivity = user.last_activity_date;
    
    // Calculate streak
    let newStreak = user.current_streak || 0;
    if (lastActivity) {
      const daysDiff = Math.floor((new Date(today) - new Date(lastActivity)) / (1000 * 60 * 60 * 24));
      if (daysDiff === 1) {
        newStreak = (user.current_streak || 0) + 1;
      } else if (daysDiff > 1) {
        newStreak = 1;
      }
    } else {
      newStreak = 1;
    }

    // Update profile
    await supabase
      .from('user_profiles')
      .update({
        gamification_points: (user.gamification_points || 0) + points,
        current_streak: newStreak,
        last_activity_date: today
      })
      .eq('id', userId);

  } catch (error) {
    console.error('Award points error:', error);
  }
}

async function checkAnalysisLimit(userId) {
  try {
    const { data: user } = await supabase
      .from('user_profiles')
      .select('resume_hub_tier, analyses_used, analyses_reset_date')
      .eq('id', userId)
      .single();

    if (!user) return false;
    if (user.resume_hub_tier === 'premium') return true;

    // Reset monthly counter if needed
    const resetDate = new Date(user.analyses_reset_date);
    const now = new Date();
    if (now.getMonth() !== resetDate.getMonth() || now.getFullYear() !== resetDate.getFullYear()) {
      await supabase
        .from('user_profiles')
        .update({
          analyses_used: 0,
          analyses_reset_date: now
        })
        .eq('id', userId);
      return true;
    }

    return user.analyses_used < 5;
  } catch (error) {
    console.error('Check limit error:', error);
    return false;
  }
}

async function incrementAnalysisCount(userId) {
  try {
    const { data: user } = await supabase
      .from('user_profiles')
      .select('analyses_used')
      .eq('id', userId)
      .single();

    if (user) {
      await supabase
        .from('user_profiles')
        .update({
          analyses_used: (user.analyses_used || 0) + 1
        })
        .eq('id', userId);
    }
  } catch (error) {
    console.error('Increment count error:', error);
  }
}

// ============================================
// PARSING HELPERS
// ============================================

function parseResumeStructure(text) {
  const sections = {
    contact: extractContactInfo(text),
    summary: extractSection(text, ['summary', 'objective', 'profile'], ['experience', 'work']),
    experience: extractSection(text, ['experience', 'work', 'employment'], ['education', 'skills']),
    education: extractSection(text, ['education', 'academic'], ['skills', 'certifications']),
    skills: extractSkills(text)
  };

  return sections;
}

function extractContactInfo(text) {
  const lines = text.split('\n').slice(0, 10); // Check first 10 lines
  const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/;
  const phoneRegex = /[\+]?[(]?[0-9]{3}[)]?[-\s\.]?[0-9]{3}[-\s\.]?[0-9]{4}/;
  
  let email = '';
  let phone = '';
  
  for (const line of lines) {
    if (!email && emailRegex.test(line)) {
      email = line.match(emailRegex)[0];
    }
    if (!phone && phoneRegex.test(line)) {
      phone = line.match(phoneRegex)[0];
    }
  }
  
  return { email, phone };
}

function extractSection(text, startKeywords, endKeywords) {
  const lowerText = text.toLowerCase();
  let startIndex = -1;
  let endIndex = text.length;
  
  // Find start
  for (const keyword of startKeywords) {
    const index = lowerText.indexOf(keyword);
    if (index !== -1 && (startIndex === -1 || index < startIndex)) {
      startIndex = index;
    }
  }
  
  // Find end
  if (startIndex !== -1 && endKeywords) {
    for (const keyword of endKeywords) {
      const index = lowerText.indexOf(keyword, startIndex + 10);
      if (index !== -1 && index < endIndex) {
        endIndex = index;
      }
    }
  }
  
  if (startIndex === -1) return '';
  
  return text.substring(startIndex, endIndex).trim();
}

function extractSkills(text) {
  const skillsSection = extractSection(text, ['skills', 'technical skills', 'competencies'], []);
  if (!skillsSection) return [];
  
  const skills = skillsSection
    .split(/[,;|\n]/)
    .map(s => s.trim())
    .filter(s => s.length > 1 && s.length < 50)
    .filter(s => !s.toLowerCase().includes('skills'));
  
  return skills;
}

// ============================================
// SERVER SETUP
// ============================================

const PORT = process.env.PORT || 3001;

app.listen(PORT, () => {
  console.log(`Resume Hub API running on port ${PORT}`);
  console.log('Environment variables required:');
  console.log('- SUPABASE_URL');
  console.log('- SUPABASE_SERVICE_KEY');
  console.log('- OPENAI_API_KEY');
});

module.exports = app;
