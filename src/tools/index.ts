import type { Tool } from '../registry.ts';
import { analyzeAudio, generateAudio, speechToText } from './audio.ts';
import {
  getGeneration,
  getModelInfo,
  healthCheck,
  searchModels,
  validateModel,
} from './catalog.ts';
import { chatCompletion, getChatCompletionStatus, startChatCompletion } from './chat.ts';
import { embedText } from './embed.ts';
import { analyzeImage, generateImage } from './image.ts';
import { decide, rerankDocuments } from './rank.ts';
import { analyzeVideo, generateVideo, getVideoStatus } from './video.ts';

/** Every tool the server offers, in the order clients list them. */
export const tools = [
  chatCompletion,
  startChatCompletion,
  getChatCompletionStatus,
  analyzeImage,
  generateImage,
  analyzeAudio,
  generateAudio,
  speechToText,
  analyzeVideo,
  generateVideo,
  getVideoStatus,
  embedText,
  rerankDocuments,
  decide,
  searchModels,
  getModelInfo,
  validateModel,
  getGeneration,
  healthCheck,
] as Tool[];
