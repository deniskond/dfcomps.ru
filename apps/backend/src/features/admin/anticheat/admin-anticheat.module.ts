import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CupDemo } from '../../../shared/entities/cup-demo.entity';
import { AnticheatCheckerService } from '../../../shared/services/anticheat-checker.service';
import { LoggerService } from '../../../shared/services/logger.service';
import { AdminAnticheatController } from './admin-anticheat.controller';
import { AdminAnticheatService } from './admin-anticheat.service';

@Module({
  imports: [TypeOrmModule.forFeature([CupDemo])],
  controllers: [AdminAnticheatController],
  providers: [AdminAnticheatService, AnticheatCheckerService, LoggerService],
})
export class AdminAnticheatModule {}
