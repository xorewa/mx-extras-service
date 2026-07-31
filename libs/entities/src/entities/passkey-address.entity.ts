import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';

export type PasskeyAddressDocument = HydratedDocument<PasskeyAddress>;

@Schema({
  collection: 'passkey-addresses',
  timestamps: true,
})
export class PasskeyAddress {
  @Prop({
    required: true,
    unique: true,
    index: true,
  })
  passKeyId!: string;

  @Prop({
    required: true,
  })
  publicKey!: string;

  @Prop({
    required: true,
    default: 0,
  })
  counter!: number;
}

export const PasskeyAddressSchema = SchemaFactory.createForClass(PasskeyAddress);
