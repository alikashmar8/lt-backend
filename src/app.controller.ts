import {
  Controller,
  Get,
  Head,
  HttpStatus,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { basename, extname } from 'path';
import { pipeline, Readable } from 'stream';
import { AppService } from './app.service';
import { UploadedFileType } from './common/enums/uploaded-file-type.enum';
import { parseRange } from './common/utils/functions';
import { S3Service } from './s3/s3.service';
import { DataSource } from 'typeorm';
import { Video } from './videos/entities/video.entity';
import { Audio } from './audios/entities/audio.entity';

// pipeline (unlike pipe) destroys the S3 stream when the listener leaves, freeing its socket.
// Both codes just mean the listener left (skip, seek, closed tab): which one fires depends on teardown order.
const LISTENER_LEFT = ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET'];
function logStreamError(err: NodeJS.ErrnoException | null) {
  if (err && !LISTENER_LEFT.includes(err.code)) console.error('media stream', err);
}

@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    private s3Service: S3Service,
    private dataSource: DataSource,
  ) {}

  @Head('media')
  async getMediaHead(@Query('key') key: string, @Res() res: Response) {
    if (!key) {
      return res.status(HttpStatus.BAD_REQUEST).send('Key is required');
    }

    try {
      const fileData = await this.s3Service.getFileMetadata(key);

      res.setHeader('Content-Type', fileData.ContentType);
      res.setHeader('Content-Length', fileData.ContentLength);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=86400'); // 1 day caching
      res.setHeader('ETag', fileData.ETag);
      res.status(HttpStatus.OK).end();
    } catch (error) {
      console.error('Error retrieving file metadata:', error);
      res.status(HttpStatus.NOT_FOUND).send('File not found');
    }
  }

  @Get('media')
  async getMedia(
    @Query('key') key: string,
    @Query('type') type: UploadedFileType,
    @Query('download') download: string,
    @Res() res: Response,
    @Req() req: Request,
  ) {
    if (!key) {
      return res.status(HttpStatus.BAD_REQUEST).send('Key is required');
    }

    try {
      const fileData = await this.s3Service.getFileMetadata(key);
      const fileSize = fileData.ContentLength;
      const range = req.headers.range;

      if (download === 'true') {
        const isAudio = type === UploadedFileType.AUDIO;
        const model = isAudio ? Audio : Video;
        const filter = isAudio ? { audioUrl: key } : { videoUrl: key };
        const mediaRecord = await this.dataSource.getRepository(model).findOne({
          where: filter,
          select: ['id', 'title'],
        });
        const ext = extname(key);
        const title = mediaRecord?.title?.trim();
        // Before the other headers: attachment() also sets Content-Type, which ours below overrides.
        // Express writes filename*=UTF-8''…, so Arabic titles survive.
        res.attachment(
          !title
            ? basename(key)
            : title.toLowerCase().endsWith(ext.toLowerCase())
              ? title
              : title + ext,
        );
      }

      res.setHeader('Content-Type', fileData.ContentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'public, max-age=86400'); // 1 day caching
      res.setHeader('ETag', fileData.ETag);

      // If no range request, serve the entire file
      if (!range) {
        const fileStream = await this.s3Service.getFileStream(key);
        res.setHeader('Content-Length', fileSize);
        res.status(HttpStatus.OK);

        pipeline(fileStream.Body as Readable, res, logStreamError);
        return;
      }

      const parsed = parseRange(range, fileSize);
      if (!parsed) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(HttpStatus.REQUESTED_RANGE_NOT_SATISFIABLE).end();
      }
      const { start, end } = parsed;

      const contentLength = end - start + 1;
      const fileStream = await this.s3Service.getFileStream(key, start, end);

      res.setHeader('Content-Length', contentLength);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.status(HttpStatus.PARTIAL_CONTENT);

      pipeline(fileStream.Body as Readable, res, logStreamError);
    } catch (error) {
      console.error('Error streaming file:', error);
      res.status(HttpStatus.NOT_FOUND).send('File not found');
    }
  }

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }
}
