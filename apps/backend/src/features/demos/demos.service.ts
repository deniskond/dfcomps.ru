import {
  DemoUploadResult,
  MapInterface,
  MulticupSystems,
  Physics,
  UploadDemoResponseInterface,
  UploadedDemoInterface,
  ValidationErrorInterface,
  VerifiedStatuses,
} from '@dfcomps/contracts';
import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Cup } from '../../shared/entities/cup.entity';
import * as moment from 'moment';
import * as fs from 'fs';
import * as path from 'path';
import { AuthService } from '../auth/auth.service';
import { UserAccessInterface } from '../../shared/interfaces/user-access.interface';
import { CupDemo } from '../../shared/entities/cup-demo.entity';
import { DemoParser } from './demo-parser/demo-parser';
import { DemoAcceptMode } from './demo-upload-mode.enum';
import { DemoCheckResultInterface } from './demo-check-result.interface';
import { DemoConfigInterface } from './demo-config.interface';
import { Match } from '../../shared/entities/match.entity';
import { MulterFileInterface } from '../../shared/interfaces/multer.interface';
import { AnticheatCheckerService, CheckerResponse } from '../../shared/services/anticheat-checker.service';
import { LoggerService } from '../../shared/services/logger.service';

const KILLOBS_WARNING = 'killobs 0';

@Injectable()
export class DemosService {
  constructor(
    @InjectRepository(Cup) private readonly cupRepository: Repository<Cup>,
    @InjectRepository(CupDemo) private readonly cupsDemosRepository: Repository<CupDemo>,
    @InjectRepository(Match) private readonly matchRepository: Repository<Match>,
    private readonly authService: AuthService,
    private readonly anticheatCheckerService: AnticheatCheckerService,
    private readonly loggerService: LoggerService,
  ) {}

  public async upload(
    accessToken: string | undefined,
    demo: MulterFileInterface,
    cupId: number,
    mapName: string,
  ): Promise<UploadDemoResponseInterface> {
    const userAccess: UserAccessInterface = await this.authService.getUserInfoByAccessToken(accessToken);

    if (!userAccess.userId) {
      this.loggerService.error(`Demo upload for cup ${cupId} and map ${mapName} failed: not authorized`);

      return {
        status: DemoUploadResult.ERROR,
        message: 'Not authorized',
      };
    }

    const cup: Cup | null = await this.cupRepository
      .createQueryBuilder('cups')
      .leftJoinAndSelect('cups.multicup', 'multicups')
      .where({ id: cupId })
      .getOne();

    if (!cup) {
      this.loggerService.error(
        `Demo upload for cup ${cupId} and map ${mapName} failed: cup not found. User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.ERROR,
        message: 'Cup not found',
      };
    }

    if (moment().isAfter(moment(cup.end_datetime))) {
      this.loggerService.error(
        `Demo upload for cup ${cupId} and map ${mapName} failed: cup already finished. User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.ERROR,
        message: 'Cup already finished',
      };
    }

    this.makeDemosDirectoryIfNotExists();

    const demoDirectory = process.env.DFCOMPS_FILES_ABSOLUTE_PATH + `/demos/cup${cup.id}`;

    if (!fs.existsSync(demoDirectory)) {
      fs.mkdirSync(demoDirectory);
    }

    const fileName = path.basename(demo.originalname);
    const pattern = new RegExp(
      `${mapName}\\[(df|mdf)\\.(vq3|cpm)\\](\\d+)\\.(\\d+)\\.(\\d{3})\\((.*)\\.(.*)\\)\\.dm_68`,
    );
    const patternMatch: RegExpMatchArray | null = fileName.match(pattern);

    if (!patternMatch) {
      this.loggerService.error(
        `Demo upload for cup ${cupId} and map ${mapName} failed: wrong df_ar_format (${fileName}). User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.ERROR,
        message: 'Wrong demo name, check df_ar_format',
      };
    }

    const physics: Physics | string = patternMatch[2];

    if (physics !== Physics.CPM && physics !== Physics.VQ3) {
      this.loggerService.error(
        `Demo upload for cup ${cupId} and map ${mapName} failed: wrong physics. User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.ERROR,
        message: 'Wrong physics',
      };
    }

    const playerDemos: CupDemo[] = await this.cupsDemosRepository
      .createQueryBuilder('cups_demos')
      .where('cups_demos.cupId = :cupId', { cupId: cup.id })
      .andWhere('cups_demos.physics = :physics', { physics })
      .andWhere('cups_demos.userId = :userId', { userId: userAccess.userId })
      .getMany();

    if (playerDemos.length >= 3) {
      this.loggerService.error(
        `Demo upload for cup ${cupId} and map ${mapName} failed: more than three demos. User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.ERROR,
        message: 'More than three demos',
      };
    }

    const demoTime: number =
      parseInt(patternMatch[3]) * 60 + parseInt(patternMatch[4]) + parseInt(patternMatch[5]) / 1000;
    const randomSuffix: string = Math.floor(Math.random() * (99999 - 10001) + 10001).toString();
    const resultFilename: string = fileName.replace(/#/g, '').replace('.dm_68', '') + `_${randomSuffix}.dm_68`;
    const demoFullName: string = demoDirectory + '/' + resultFilename;

    fs.writeFileSync(demoFullName, demo.buffer);

    const demoAcceptMode =
      cup.multicup?.system === MulticupSystems.SDC ? DemoAcceptMode.OFFLINE_ONLY : DemoAcceptMode.OFFLINE_AND_ONLINE;

    const demoCheckResult: DemoCheckResultInterface = this.checkDemo(
      demoFullName,
      mapName,
      physics,
      null,
      demoAcceptMode,
      demoTime,
    );

    if (demoCheckResult.valid) {
      const areOverbouncesEnabled: boolean = demoCheckResult.warnings.includes(KILLOBS_WARNING);

      await this.cupsDemosRepository
        .createQueryBuilder()
        .insert()
        .into(CupDemo)
        .values([
          {
            user: { id: userAccess.userId },
            cup: { id: cup.id },
            demopath: resultFilename,
            map: mapName,
            time: demoCheckResult.time || demoTime,
            physics,
            obs: areOverbouncesEnabled,
            verified_status: VerifiedStatuses.UNWATCHED,
            impressive: false,
            maxSpeed: demoCheckResult.maxSpeed,
          },
        ])
        .execute();

      this.loggerService.info(
        `Demo upload for cup ${cupId} and map ${mapName} success. Demo: ${resultFilename}. User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.SUCCESS,
        errors: demoCheckResult.errors,
        warnings: demoCheckResult.warnings,
        overbounceTimes: areOverbouncesEnabled ? await this.getOverbounceTimes(demo.buffer, resultFilename) : [],
      };
    } else {
      fs.rmSync(demoFullName);

      this.loggerService.error(
        `Demo upload for cup ${cupId} and map ${mapName} failed: invalid demo. Validation errors: ${JSON.stringify(
          demoCheckResult.errors,
        )}. User ID: ${userAccess.userId}`,
      );

      return {
        status: DemoUploadResult.INVALID,
        errors: demoCheckResult.errors,
        warnings: demoCheckResult.warnings,
      };
    }
  }

  public async matchUpload(
    accessToken: string | undefined,
    demo: MulterFileInterface,
  ): Promise<UploadDemoResponseInterface> {
    const userAccess: UserAccessInterface = await this.authService.getUserInfoByAccessToken(accessToken);

    if (!userAccess.userId) {
      return {
        status: DemoUploadResult.ERROR,
        message: 'Not authorized',
      };
    }

    const match: Match | null = await this.matchRepository
      .createQueryBuilder('matches')
      .where({ is_finished: false })
      .andWhere('first_player_id = :userId OR second_player_id = :userId', { userId: userAccess.userId })
      .getOne();

    if (!match) {
      return {
        status: DemoUploadResult.ERROR,
        message: 'Match not found',
      };
    }

    if (!match.map) {
      return {
        status: DemoUploadResult.ERROR,
        message: 'Map was not selected yet',
      };
    }

    this.makeDemosDirectoryIfNotExists();

    const demoDirectory = process.env.DFCOMPS_FILES_ABSOLUTE_PATH + `/demos/matches/match${match.id}`;

    if (!fs.existsSync(demoDirectory)) {
      fs.mkdirSync(demoDirectory);
    }

    const matchMap: MapInterface = JSON.parse(match.map);
    const mapName = matchMap.name;
    const fileName = path.basename(demo.originalname);
    const pattern = new RegExp(`${mapName.toLowerCase()}\\[(.*)df\\.(.*)\\](\\d+)\\.(\\d+)\\.(\\d+)\\((.*)\\)\\.dm_68`);
    const patternMatch: RegExpMatchArray | null = fileName.toLowerCase().match(pattern);

    if (!patternMatch) {
      return {
        status: DemoUploadResult.ERROR,
        message: 'Wrong demo name',
      };
    }

    const physics: Physics | string = patternMatch[2];

    if (physics !== match.physics) {
      return {
        status: DemoUploadResult.ERROR,
        message: 'Wrong physics',
      };
    }

    const demoTime: number =
      parseInt(patternMatch[3]) * 60 + parseInt(patternMatch[4]) + parseInt(patternMatch[5]) / 1000;

    const previousPlayerTime: number | null =
      userAccess.userId === match.first_player_id ? match.first_player_time : match.second_player_time;

    if (previousPlayerTime && demoTime > previousPlayerTime) {
      return {
        status: DemoUploadResult.SUCCESS,
        message: previousPlayerTime.toString(),
      };
    }

    const randomSuffix: string = Math.floor(Math.random() * (99999 - 10001) + 10001).toString();
    const resultFilename: string = fileName.replace(/#/g, '').replace('.dm_68', '') + `_${randomSuffix}.dm_68`;
    const demoFullName: string = demoDirectory + '/' + resultFilename;

    fs.writeFileSync(demoFullName, demo.buffer);

    const demoCheckResult: DemoCheckResultInterface = this.checkDemo(
      demoFullName,
      mapName,
      physics,
      match.security_code,
      DemoAcceptMode.OFFLINE_AND_ONLINE,
      demoTime,
    );

    if (demoCheckResult.valid) {
      if (userAccess.userId === match.first_player_id) {
        await this.matchRepository
          .createQueryBuilder()
          .update(Match)
          .set({
            first_player_time: demoCheckResult.time || demoTime,
            first_player_demo: resultFilename,
          })
          .where({ first_player_id: userAccess.userId })
          .andWhere({ is_finished: false })
          .execute();
      } else {
        await this.matchRepository
          .createQueryBuilder()
          .update(Match)
          .set({
            second_player_time: demoCheckResult.time || demoTime,
            second_player_demo: resultFilename,
          })
          .where({ second_player_id: userAccess.userId })
          .andWhere({ is_finished: false })
          .execute();
      }

      return {
        status: DemoUploadResult.SUCCESS,
        message: demoTime.toString(),
      };
    } else {
      return {
        status: DemoUploadResult.INVALID,
        errors: demoCheckResult.errors,
      };
    }
  }

  public async deleteDemo(
    accessToken: string | undefined,
    cupId: number,
    demoName: string,
  ): Promise<UploadedDemoInterface[]> {
    const userAccess: UserAccessInterface = await this.authService.getUserInfoByAccessToken(accessToken);

    if (!userAccess.userId) {
      this.loggerService.error(`Demo delete for cup ${cupId} and demo ${demoName} failed: not authorized`);
      throw new UnauthorizedException("Can't delete demo while unauthorized");
    }

    const cup: Cup | null = await this.cupRepository.createQueryBuilder('cups').where({ id: cupId }).getOne();

    if (!cup) {
      this.loggerService.error(
        `Demo delete for cup ${cupId} and demo ${demoName} failed: cup not found. User ID: ${userAccess.userId}`,
      );
      throw new BadRequestException(`No cup with id = ${cupId}`);
    }

    if (moment().isAfter(moment(cup.end_datetime))) {
      this.loggerService.error(
        `Demo delete for cup ${cupId} and demo ${demoName} failed: cup already finished. User ID: ${userAccess.userId}`,
      );
      throw new BadRequestException('Cup already finished');
    }

    // Reject any demoName that is not a plain filename
    if (demoName !== path.basename(demoName)) {
      this.loggerService.error(
        `Demo delete for cup ${cupId} and demo ${demoName} failed: invalid demo name. User ID: ${userAccess.userId}`,
      );
      throw new BadRequestException('Invalid demo name');
    }

    // Verify the demo belongs to the requesting user before deleting anything
    const ownedDemo: CupDemo | null = await this.cupsDemosRepository
      .createQueryBuilder('cups_demos')
      .where('cups_demos.cupId = :cupId', { cupId: cup.id })
      .andWhere('cups_demos.userId = :userId', { userId: userAccess.userId })
      .andWhere('cups_demos.demopath = :demopath', { demopath: demoName })
      .getOne();

    if (!ownedDemo) {
      this.loggerService.error(
        `Demo delete for cup ${cupId} and demo ${demoName} failed: demo not found for user. User ID: ${userAccess.userId}`,
      );
      throw new BadRequestException(`No demo with name = ${demoName}`);
    }

    const demoPath: string = process.env.DFCOMPS_FILES_ABSOLUTE_PATH + `/demos/cup${cup.id}/${demoName}`;

    if (fs.existsSync(demoPath)) {
      fs.rmSync(demoPath);
    }

    await this.cupsDemosRepository
      .createQueryBuilder('cups_demos')
      .delete()
      .from(CupDemo)
      .where({ id: ownedDemo.id })
      .execute();

    const remainingDemos: CupDemo[] = await this.cupsDemosRepository
      .createQueryBuilder('cups_demos')
      .where('cups_demos.cupId = :cupId', { cupId: cup.id })
      .andWhere('cups_demos.userId = :userId', { userId: userAccess.userId })
      .getMany();

    this.loggerService.info(`Demo delete for cup ${cupId} and demo ${demoName} success. User ID: ${userAccess.userId}`);

    return remainingDemos.map(({ demopath, physics, time }: CupDemo) => ({
      demopath,
      physics,
      time,
    }));
  }

  /** The demo is already accepted at this point, so a failed check only means that no overbounces are reported */
  private async getOverbounceTimes(demo: Buffer, fileName: string): Promise<string[]> {
    const formData = new FormData();

    formData.append('demo', new Blob([new Uint8Array(demo)]), fileName);

    const { status, body }: CheckerResponse = await this.anticheatCheckerService.call({
      method: 'POST',
      url: '/overbounces',
      data: formData,
    });

    if (status !== 200) {
      this.loggerService.error(`Overbounces check of demo ${fileName} failed with status ${status}`);

      return [];
    }

    return (body as { times?: string[] }).times ?? [];
  }

  private makeDemosDirectoryIfNotExists(): void {
    const demosDirectory = process.env.DFCOMPS_FILES_ABSOLUTE_PATH + `/demos`;

    if (!fs.existsSync(demosDirectory)) {
      fs.mkdirSync(demosDirectory);
    }
  }

  private checkDemo(
    demoPath: string,
    mapName: string,
    physics: Physics,
    securityCode: string | null = null,
    demoAcceptMode = DemoAcceptMode.OFFLINE_AND_ONLINE,
    demoTime: number,
  ): DemoCheckResultInterface {
    const demoConfig: DemoConfigInterface | null = new DemoParser().parseDemo(demoPath);

    if (!demoConfig) {
      return {
        valid: false,
        errors: { parse_failed: { message: 'Demo file could not be parsed' } },
        warnings: [],
        maxSpeed: null,
        time: null,
      };
    }

    let valid = true;
    const errors: Record<string, ValidationErrorInterface> = {};
    const warnings = [];
    const isOfflineDemo = demoConfig.defragGameType && demoConfig.defragGameType === '1';
    const maxSpeed: number | null = Number(demoConfig.maxSpeed) || null;

    // 1v1 upload check
    if (securityCode !== null && !demoConfig.rawDemoInfo.match(securityCode)) {
      valid = false;
      errors.name = {
        actual: 'wrong code',
        expected: securityCode,
      };
    }

    if (demoAcceptMode === DemoAcceptMode.OFFLINE_ONLY && !isOfflineDemo) {
      valid = false;
      errors.demo_type = {
        actual: 'online',
        expected: 'offline',
      };
    }

    const [minutes, seconds, milliseconds] = demoConfig.time?.split('.') ?? [];
    const parsedTime: number | null =
      minutes !== undefined && seconds !== undefined && milliseconds !== undefined
        ? parseInt(minutes) * 60 + parseInt(seconds) + parseInt(milliseconds) / 1000
        : null;

    if (parsedTime === null) {
      valid = false;
      errors.no_finish = {
        actual: 'no finish',
        expected: 'finished run',
      };
    } else if (parsedTime !== demoTime) {
      valid = false;
      errors.demoname_time = {
        actual: demoTime.toString(),
        expected: parsedTime.toString(),
      };
    }

    // offline unique checks
    if (isOfflineDemo) {
      if (demoConfig.serverFPS !== '125') {
        valid = false;
        errors.defrag_svfps = {
          actual: demoConfig.serverFPS,
          expected: '125',
        };
      }
      if (demoConfig.handicap !== '100') {
        valid = false;
        errors.handicap = {
          actual: demoConfig.handicap,
          expected: '100',
        };
      }
    }

    if (demoConfig.g_synchronousClients === '0' && demoConfig.pmove_fixed === '0') {
      valid = false;
      errors.pmove_and_gsync = {
        actual: 'g_synchronousclients=0, pmove_fixed=0',
        expected: 'g_synchronousclients=1 OR pmove_fixed=1',
      };
    }

    if (demoConfig.mapName.toLowerCase() !== mapName.toLowerCase()) {
      valid = false;
      errors.mapname = {
        actual: demoConfig.mapName.toLowerCase(),
        expected: mapName.toLowerCase(),
      };
    }

    if (parseInt(demoConfig.defragVersion) < 19123) {
      valid = false;
      errors.defrag_version = {
        actual: demoConfig.defragVersion,
        expected: '1.91.23 or higher',
      };
    }

    if (demoConfig.physic !== physics) {
      valid = false;
      errors.physics = {
        actual: demoConfig.physic,
        expected: physics,
      };
    }

    if (demoConfig.g_gravity !== '800') {
      valid = false;
      errors.g_gravity = {
        actual: demoConfig.g_gravity,
        expected: '800',
      };
    }

    if (demoConfig.g_knockback !== '1000') {
      valid = false;
      errors.g_knockback = {
        actual: demoConfig.g_knockback,
        expected: '1000',
      };
    }

    if (demoConfig.g_speed !== '320') {
      valid = false;
      errors.g_speed = {
        actual: demoConfig.g_speed,
        expected: '320',
      };
    }

    if (demoConfig.pmove_msec !== '8') {
      valid = false;
      errors.pmove_msec = {
        actual: demoConfig.pmove_msec,
        expected: '8',
      };
    }

    if (demoConfig.sv_cheats !== '0') {
      valid = false;
      errors.sv_cheats = {
        actual: demoConfig.sv_cheats,
        expected: '0',
      };
    }

    if (demoConfig.timescale !== '1') {
      valid = false;
      errors.timescale = {
        actual: demoConfig.timescale,
        expected: '1',
      };
    }

    if (demoConfig.isTimeReset) {
      valid = false;
      errors.timereset = {
        actual: 'TR',
        expected: 'no TR',
      };
    }

    if (demoConfig.areOBsEnabled === '1') {
      warnings.push(KILLOBS_WARNING);
    }

    return {
      valid,
      errors,
      warnings,
      maxSpeed,
      time: parsedTime,
    };
  }
}
