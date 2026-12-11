import mongoose, { Model, Schema, Types } from 'mongoose';
import type { MediaType } from './Media';

export interface UploadSessionData {
  _id: string;
  adminId: string;
  mediaId: Types.ObjectId;
  eventId: Types.ObjectId;
  editionId: Types.ObjectId;
  attendeeId: Types.ObjectId;
  type: MediaType;
  name: string;
  mimeType: string;
  size: number;
  key: string;
  bucket: string;
  multipartId?: string;
  completedAt?: Date;
  expiresAt: Date;
}

const schema = new Schema<UploadSessionData>({
  _id: { type: String, required: true },
  adminId: { type: String, required: true },
  mediaId: { type: Schema.Types.ObjectId, required: true },
  eventId: { type: Schema.Types.ObjectId, required: true },
  editionId: { type: Schema.Types.ObjectId, required: true },
  attendeeId: { type: Schema.Types.ObjectId, required: true },
  type: { type: String, enum: ['photo', 'video'], required: true },
  name: { type: String, required: true },
  mimeType: { type: String, required: true },
  size: { type: Number, required: true },
  key: { type: String, required: true },
  bucket: { type: String, required: true },
  multipartId: String,
  completedAt: Date,
  expiresAt: { type: Date, required: true, expires: 0 },
});

const UploadSession: Model<UploadSessionData> = mongoose.models.UploadSession
  || mongoose.model<UploadSessionData>('UploadSession', schema);

export default UploadSession;
