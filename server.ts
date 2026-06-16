import express from "express";
import path from "path";
import fs from "fs";
import { createServer as createViteServer } from "vite";
import cors from "cors";
import { GoogleGenAI } from "@google/genai";
import admin from "firebase-admin";
import { getFirestore } from "firebase-admin/firestore";
import "dotenv/config";

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  }
}

async function startServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;

  app.use(express.json());
  app.use(cors());

  // 1. Firebase Admin & Firestore Setup
  let db: admin.firestore.Firestore | null = null;
  let firebaseEnabled = false;

  const inMemoryHistory: Array<{ productInfo: string; tone: string; language: string; hooks: string[]; createdAt: Date }> = [];
  const inMemoryBriefs: Array<{ brandName: string; productName: string; productLink: string; briefGoal: string; creatorVibe: string; hookStyle: string; customInstructions: string; createdAt: Date }> = [];
  const inMemoryCreators: Array<{ creatorName: string; socialHandle: string; socialPlatform: string; portfolioUrl: string; creatorVibe: string; pitch: string; createdAt: Date }> = [];

  try {
    const configPath = path.join(process.cwd(), "firebase-applet-config.json");
    if (fs.existsSync(configPath)) {
      const firebaseConfig = JSON.parse(fs.readFileSync(configPath, "utf8"));
      
      let appInstance;
      if (admin.apps.length === 0) {
        console.log("Firebase Env Details - GOOGLE_CLOUD_PROJECT:", process.env.GOOGLE_CLOUD_PROJECT, "GCLOUD_PROJECT:", process.env.GCLOUD_PROJECT);
        try {
          appInstance = admin.initializeApp();
          console.log("Successfully initialized Firebase Admin app instance using Application Default Credentials (ADC).");
        } catch (adcError: any) {
          console.log(`Could not initialize using ADC values, falling back to config projectId: ${firebaseConfig.projectId}. Error: ${adcError.message}`);
          appInstance = admin.initializeApp({
            projectId: firebaseConfig.projectId,
          });
        }
      } else {
        appInstance = admin.apps[0];
      }
      
      const dbId = firebaseConfig.firestoreDatabaseId || "(default)";
      console.log(`Attempting to connect Firestore with database ID: ${dbId}`);
      db = getFirestore(appInstance!, dbId);
      firebaseEnabled = true;

      // Small read test to verify database connectivity on bootstrap
      try {
        await db.collection("searches").limit(1).get();
        console.log(`Verified database connectivity with remote Firestore instance ID: ${dbId}`);
      } catch (testErr: any) {
        const errorMsg = testErr?.message || String(testErr);
        const errorCode = testErr?.code;
        console.warn(`Warning: Test connection to database ID '${dbId}' failed (code: ${errorCode}): ${errorMsg}`);
        
        // If the custom database ID fails for any reason (e.g. NOT_FOUND or PERMISSION_DENIED), fallback to "(default)"
        if (dbId !== "(default)") {
          console.log("Attempting automatic database fallback to '(default)' due to initial connection failure...");
          db = getFirestore(appInstance!, "(default)");
          try {
            await db.collection("searches").limit(1).get();
            console.log("Verified connectivity fallback with '(default)' database instance.");
          } catch (defaultTestErr: any) {
            console.error("Fallback to '(default)' database also failed:", defaultTestErr.message || defaultTestErr);
            // Revert back or keep as default
          }
        }
      }
    } else {
      console.warn("firebase-applet-config.json not found. Operating in local memory fallback mode.");
    }
  } catch (err: any) {
    console.error("Firebase Admin initialization error (app will run in memory fallback mode):", err.message || err);
  }

  // Error logging decorator compliant with firebase-integration skill guidelines
  function handleFirestoreError(error: unknown, operationType: OperationType, dbPath: string | null, shouldThrow = true) {
    const errInfo: FirestoreErrorInfo = {
      error: error instanceof Error ? error.message : String(error),
      authInfo: {}, // Run-as admin, client security token not populated directly inside admin sdk
      operationType,
      path: dbPath
    };
    console.error("Firestore Error Logged: ", JSON.stringify(errInfo));
    if (shouldThrow) {
      throw new Error(JSON.stringify(errInfo));
    }
  }

  // 1.1 ads.txt for AdSense authorized seller verification
  app.get("/ads.txt", (req, res) => {
    res.type("text/plain");
    res.send("google.com, pub-3095153368196251, DIRECT, f08c47fec0942fa0");
  });

  // 1.2 API Endpoint for Scroll-Stop Hook Generation
  app.post("/api/generate-hook", async (req, res) => {
    const { productInfo, tone, language } = req.body;

    if (!productInfo || !tone) {
      return res.status(400).json({ error: "Missing productInfo or tone" });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({ error: "GEMINI_API_KEY environment variable is missing." });
    }

    try {
      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      
      const isEnglish = language === "English";
      let prompt = "";
      if (isEnglish) {
        prompt = `You are a world-class direct-response copywriter.
        Create 4 different scroll-stopping, high-converting ad hooks for this product/service: "${productInfo}".
        The tone to use is: "${tone}".
        Output language MUST be entirely in English (American English style, professional, colloquial, and natural).
        Provide only a valid JSON array of strings containing the hooks. Do not include markdown formatting or explanations.
        Format: ["Hook 1", "Hook 2", "Hook 3", "Hook 4"]`;
      } else {
        prompt = `Gagampanan mo ang papel ng isang world-class direct-response copywriter. 
        Gumawa ng 4 na magkakaibang scroll-stopping ad hooks para sa produkto/serbisyo na ito: "${productInfo}".
        Ang gagamiting tono ay: "${tone}".
        Ang wika o lenggwahe ng resulta ay dapat na Tagalog (natural, conversational, at kaakit-akit sa mga Pilipinong manonood).
        Magbigay lamang ng valid JSON array ng mga string na naglalaman ng hooks. Huwag maglagay ng markdown formatting o paliwanag.
        Format: ["Hook 1", "Hook 2", "Hook 3", "Hook 4"]`;
      }

      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
      });

      const cleanedText = (response.text || "").trim().replace(/^```json|```$/g, "");
      const hooks = JSON.parse(cleanedText);

      const logData = {
        productInfo,
        tone,
        language: language || "Tagalog",
        hooks,
        createdAt: new Date()
      };

      if (firebaseEnabled && db) {
        try {
          await db.collection("searches").add({
            ...logData,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        } catch (dbError: any) {
          console.warn("Warning: Failed to save search history to Firestore, fallback to in-memory:", dbError.message || dbError);
          inMemoryHistory.unshift(logData);
          handleFirestoreError(dbError, OperationType.WRITE, "searches", false);
        }
      } else {
        inMemoryHistory.unshift(logData);
      }

      if (inMemoryHistory.length > 50) {
        inMemoryHistory.pop();
      }

      res.json({ hooks });
    } catch (error: any) {
      console.error("Error generating hooks:", error);
      res.status(500).json({
        error: "Failed to generate hooks from AI backend.",
        details: error.message,
      });
    }
  });

  // API Route for Regenerating a Single Hook
  app.post("/api/regenerate-hook", async (req, res) => {
    try {
      const { productInfo, tone, oldHook, language } = req.body;

      if (!productInfo || !oldHook) {
        return res.status(400).json({ error: "Product information and old hook are required." });
      }

      if (!process.env.GEMINI_API_KEY) {
        return res.status(500).json({ error: "GEMINI_API_KEY environment variable is missing." });
      }

      const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
      
      const isEnglish = language === "English";
      let prompt = "";
      if (isEnglish) {
        prompt = `You are a world-class direct-response copywriter.
        Create 1 NEW variation for this ad hook: "${oldHook}" 
        (Product: "${productInfo}"). Tone to use: "${tone}".
        The new hook must be different from the old one.
        Output language MUST be English.
        Provide the response as plain text only. Do not include markdown formatting or explanations.`;
      } else {
        prompt = `Gagampanan mo ang papel ng isang world-class direct-response copywriter.
        Gumawa ng 1 BAGONG variation para sa ad hook na ito: "${oldHook}" 
        (Produkto: "${productInfo}"). Tonong gagamitin: "${tone}".
        Ang wika o lenggwahe ng resulta ay dapat na Tagalog.
        Hindi dapat magkapareho ang bagong hook at ang luma.
        Ibigay ang sagot bilang plain text lamang. Walang markdown formatting o paliwanag.`;
      }

      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: prompt,
      });

      let responseText = response.text || "";
      responseText = responseText.replace(/```json/g, "").replace(/```/g, "").trim();

      res.json({ hook: responseText });
    } catch (error) {
      console.error("Error regenerating AI hook:", error);
      res.status(500).json({ error: "Failed to regenerate hook. Please try again later." });
    }
  });

  // Unique lists endpoint for search query history in sidebar
  app.get("/api/recent-searches", async (req, res) => {
    try {
      if (firebaseEnabled && db) {
        try {
          const searchesSnap = await db.collection("searches")
            .orderBy("createdAt", "desc")
            .limit(25)
            .get();
          
          const uniqueSearches = [...new Set(searchesSnap.docs.map((doc) => doc.data().productInfo))].slice(0, 5);
          return res.json(uniqueSearches);
        } catch (dbError: any) {
          console.warn("Warning: Failed to fetch searches from Firestore. Using memory list:", dbError.message || dbError);
          const uniqueSearches = [...new Set(inMemoryHistory.map((item) => item.productInfo))].slice(0, 5);
          res.json(uniqueSearches);
          handleFirestoreError(dbError, OperationType.LIST, "searches", false);
        }
      } else {
        const uniqueSearches = [...new Set(inMemoryHistory.map((item) => item.productInfo))].slice(0, 5);
        res.json(uniqueSearches);
      }
    } catch (error: any) {
      console.error("Error processing recent searches path list:", error);
      res.json([]);
    }
  });

  // UGC Brief - POST (Create Brief)
  app.post("/api/ugc-brief", async (req, res) => {
    try {
      const { brandName, productName, productLink, briefGoal, creatorVibe, hookStyle, customInstructions } = req.body;
      
      if (!brandName || !productName) {
        return res.status(400).json({ error: "Brand Name and Product Name are required." });
      }

      const briefData = {
        brandName,
        productName,
        productLink: productLink || "",
        briefGoal: briefGoal || "Sales conversion",
        creatorVibe: creatorVibe || "Energetic",
        hookStyle: hookStyle || "Direct",
        customInstructions: customInstructions || "",
        createdAt: new Date()
      };

      if (firebaseEnabled && db) {
        try {
          await db.collection("briefs").add({
            ...briefData,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        } catch (dbError: any) {
          console.warn("Warning: Failed to save brief to Firestore. Fallback to in-memory:", dbError.message || dbError);
          inMemoryBriefs.unshift(briefData);
          handleFirestoreError(dbError, OperationType.WRITE, "briefs", false);
        }
      } else {
        inMemoryBriefs.unshift(briefData);
        if (inMemoryBriefs.length > 50) inMemoryBriefs.pop();
      }

      res.json({ success: true, message: "UGC creative brief saved successfully!", brief: briefData });
    } catch (error: any) {
      console.error("Error saving UGC brief:", error);
      res.status(500).json({ error: "Failed to save creative brief.", details: error.message });
    }
  });

  // UGC Brief - GET (List Briefs)
  app.get("/api/ugc-brief", async (req, res) => {
    try {
      if (firebaseEnabled && db) {
        try {
          const briefsSnap = await db.collection("briefs")
            .orderBy("createdAt", "desc")
            .limit(10)
            .get();

          const briefs = briefsSnap.docs.map((doc) => {
            const data = doc.data();
            return {
              id: doc.id,
              ...data,
              createdAt: data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate() : new Date()
            };
          });
          return res.json(briefs);
        } catch (dbError: any) {
          console.warn("Warning: Failed to fetch briefs from Firestore. Loading inMemoryBriefs:", dbError.message || dbError);
          res.json(inMemoryBriefs);
          handleFirestoreError(dbError, OperationType.LIST, "briefs", false);
        }
      } else {
        res.json(inMemoryBriefs);
      }
    } catch (error: any) {
      console.error("Error retrieving briefs path:", error);
      res.json(inMemoryBriefs);
    }
  });

  // Creator Application - POST
  app.post("/api/creator-apply", async (req, res) => {
    try {
      const { creatorName, socialHandle, socialPlatform, portfolioUrl, creatorVibe, pitch } = req.body;

      if (!creatorName || !socialHandle) {
        return res.status(400).json({ error: "Creator Name and Social Handle are required." });
      }

      const appData = {
        creatorName,
        socialHandle,
        socialPlatform: socialPlatform || "TikTok",
        portfolioUrl: portfolioUrl || "",
        creatorVibe: creatorVibe || "Energetic",
        pitch: pitch || "",
        createdAt: new Date()
      };

      if (firebaseEnabled && db) {
        try {
          await db.collection("applications").add({
            ...appData,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
        } catch (dbError: any) {
          console.warn("Warning: Failed to save application to Firestore. Fallback to in-memory:", dbError.message || dbError);
          inMemoryCreators.unshift(appData);
          handleFirestoreError(dbError, OperationType.WRITE, "applications", false);
        }
      } else {
        inMemoryCreators.unshift(appData);
        if (inMemoryCreators.length > 50) inMemoryCreators.pop();
      }

      res.json({ success: true, message: "Thank you for applying to the GETSTOCK56 creator network!", application: appData });
    } catch (error: any) {
      console.error("Error saving creator application:", error);
      res.status(500).json({ error: "Failed to process application.", details: error.message });
    }
  });

  // Creator Application - GET
  app.get("/api/creator-apply", async (req, res) => {
    try {
      if (firebaseEnabled && db) {
        try {
          const appsSnap = await db.collection("applications")
            .orderBy("createdAt", "desc")
            .limit(15)
            .get();

          const applications = appsSnap.docs.map((doc) => {
            const data = doc.data();
            return {
              id: doc.id,
              ...data,
              createdAt: data.createdAt && typeof data.createdAt.toDate === "function" ? data.createdAt.toDate() : new Date()
            };
          });
          return res.json(applications);
        } catch (dbError: any) {
          console.warn("Warning: Failed to fetch applications from Firestore. Loading inMemoryCreators:", dbError.message || dbError);
          res.json(inMemoryCreators);
          handleFirestoreError(dbError, OperationType.LIST, "applications", false);
        }
      } else {
        res.json(inMemoryCreators);
      }
    } catch (error: any) {
      console.error("Error retrieving creator applications path:", error);
      res.json(inMemoryCreators);
    }
  });

  // Vite middleware or static server assets serving
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(Number(PORT), "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
