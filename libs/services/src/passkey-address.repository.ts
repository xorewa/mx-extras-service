import { PasskeyAddress, PasskeyAddressDocument } from '@libs/entities';
import { ConflictException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';

@Injectable()
export class PasskeyAddressRepository {
  constructor(
    @InjectModel(PasskeyAddress.name) private readonly passkeyAddressModel: Model<PasskeyAddressDocument>,
  ) { }

  async create(passkeyAddress: PasskeyAddress): Promise<PasskeyAddress> {
    try {
      return await this.passkeyAddressModel.create(passkeyAddress);
    } catch (error: any) {
      if (error?.code === 11000) {
        throw new ConflictException('Passkey already registered');
      }

      throw error;
    }
  }

  async findByPassKeyId(passKeyId: string): Promise<PasskeyAddress | null> {
    return await this.passkeyAddressModel.findOne({ passKeyId }).lean().exec();
  }

  async updateCounter(passKeyId: string, counter: number): Promise<void> {
    await this.passkeyAddressModel.updateOne({ passKeyId }, { $set: { counter } }).exec();
  }
}
