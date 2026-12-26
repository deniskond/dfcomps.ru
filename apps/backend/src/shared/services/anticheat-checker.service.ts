import { Injectable } from '@nestjs/common';
import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { LoggerService } from './logger.service';

export interface CheckerResponse {
  status: number;
  body: unknown;
}

const CHECKER_URL = process.env.NODE_ENV === 'production' ? 'http://dfcomps-anticheat:3000' : 'http://localhost:3000';
const DEFAULT_TIMEOUT_MS = 10000;

@Injectable()
export class AnticheatCheckerService {
  constructor(private readonly loggerService: LoggerService) {}

  /** Never throws: connection problems are returned as 502, missing configuration as 503 */
  public async call(config: AxiosRequestConfig): Promise<CheckerResponse> {
    const apiKey: string | undefined = process.env.ANTICHEAT_API_KEY;

    if (!apiKey) {
      return { status: 503, body: { error: 'checker_not_configured' } };
    }

    try {
      const response: AxiosResponse = await axios.request({
        baseURL: CHECKER_URL,
        timeout: DEFAULT_TIMEOUT_MS,
        maxRedirects: 0,
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        validateStatus: () => true,
        ...config,
        headers: { 'X-Api-Key': apiKey },
      });

      if (response.status === 401) {
        this.loggerService.error('Anticheat checker refused ANTICHEAT_API_KEY');
      }

      return { status: response.status, body: response.data };
    } catch {
      return { status: 502, body: { error: 'checker_unavailable' } };
    }
  }
}
