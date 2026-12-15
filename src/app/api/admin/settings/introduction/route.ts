import {
  ListObjectsV2Command,
  S3Client,
  DeleteObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NextRequest, NextResponse } from 'next/server';
import { verifyToken } from '@/lib/jwt';

const r2Client = new S3Client({
  region: 'auto',
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  },
});

const bucketName = process.env.R2_BUCKET_NAME || '';
const publicDomain = process.env.R2_PUBLIC_DOMAIN || '';
const prefix = 'howdoyoudo/files/introduction/';

// GET - 현재 업로드된 파일 정보 가져오기
export async function GET(request: NextRequest) {
  try {
    const token = request.cookies.get('admin_token')?.value;
    if (!token || !verifyToken(token)) {
      return NextResponse.json(
        { success: false, error: '인증이 필요합니다.' },
        { status: 401 }
      );
    }

    const list = await r2Client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: prefix,
      })
    );

    if (!list.Contents || list.Contents.length === 0) {
      return NextResponse.json({
        success: true,
        data: null,
      });
    }

    const pdfFile = list.Contents.find(item => item.Key?.endsWith('.pdf'));
    
    if (!pdfFile || !pdfFile.Key) {
      return NextResponse.json({
        success: true,
        data: null,
      });
    }

    // 파일명 추출 (경로 제거)
    const fileName = pdfFile.Key.split('/').pop() || '';
    
    // 파일 크기를 MB로 변환
    const fileSizeInMB = pdfFile.Size ? (pdfFile.Size / (1024 * 1024)).toFixed(2) : '0';
    
    // 최종 수정일
    const updatedAt = pdfFile.LastModified 
      ? new Date(pdfFile.LastModified).toLocaleDateString('ko-KR', {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).replace(/\. /g, '.').replace(/\.$/, '')
      : '';

    // URL 생성
    const encodedKey = pdfFile.Key.split('/').map(encodeURIComponent).join('/');
    const fileUrl = `${publicDomain}/${encodedKey}`;

    return NextResponse.json({
      success: true,
      data: {
        name: fileName,
        size: `${fileSizeInMB} MB`,
        updatedAt,
        url: fileUrl,
        key: pdfFile.Key,
      },
    });
  } catch (error) {
    console.error('파일 정보 조회 오류:', error);
    return NextResponse.json(
      { success: false, error: '파일 정보를 가져오는데 실패했습니다.' },
      { status: 500 }
    );
  }
}

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

function isAuthorized(request: NextRequest) {
  const token = request.cookies.get('admin_token')?.value;
  return !!token && !!verifyToken(token);
}

// POST - 업로드용 presigned URL 발급
// Vercel Functions 요청 본문 한도(4.5MB) 때문에 파일은 브라우저가 R2로 직접 PUT 한다.
export async function POST(request: NextRequest) {
  try {
    if (!isAuthorized(request)) {
      return NextResponse.json(
        { success: false, error: '인증이 필요합니다.' },
        { status: 401 }
      );
    }

    const { fileName, fileType, fileSize } = (await request.json()) as {
      fileName?: string;
      fileType?: string;
      fileSize?: number;
    };

    if (!fileName || typeof fileSize !== 'number') {
      return NextResponse.json(
        { success: false, error: '파일 정보가 올바르지 않습니다.' },
        { status: 400 }
      );
    }

    if (fileType !== 'application/pdf' || !fileName.toLowerCase().endsWith('.pdf')) {
      return NextResponse.json(
        { success: false, error: 'PDF 파일만 업로드 가능합니다.' },
        { status: 400 }
      );
    }

    if (fileSize > MAX_FILE_SIZE) {
      return NextResponse.json(
        { success: false, error: '파일 크기는 10MB를 초과할 수 없습니다.' },
        { status: 400 }
      );
    }

    // 경로 조작 방지: 파일명에서 디렉터리 구분자 제거
    const safeName = fileName.replace(/[\\/]/g, '_');
    const key = `${prefix}${safeName}`;

    const uploadUrl = await getSignedUrl(
      r2Client,
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        ContentType: 'application/pdf',
      }),
      { expiresIn: 300 }
    );

    return NextResponse.json({ success: true, data: { uploadUrl, key } });
  } catch (error) {
    console.error('presigned URL 발급 오류:', error);
    return NextResponse.json(
      { success: false, error: '업로드 준비에 실패했습니다.' },
      { status: 500 }
    );
  }
}

// PUT - 업로드 완료 처리 (업로드 확인 후 기존 파일 삭제)
export async function PUT(request: NextRequest) {
  try {
    if (!isAuthorized(request)) {
      return NextResponse.json(
        { success: false, error: '인증이 필요합니다.' },
        { status: 401 }
      );
    }

    const { key } = (await request.json()) as { key?: string };

    if (!key || !key.startsWith(prefix) || key.slice(prefix.length).includes('/') || !key.toLowerCase().endsWith('.pdf')) {
      return NextResponse.json(
        { success: false, error: '잘못된 파일 경로입니다.' },
        { status: 400 }
      );
    }

    // 1. 업로드된 파일 확인
    let head;
    try {
      head = await r2Client.send(new HeadObjectCommand({ Bucket: bucketName, Key: key }));
    } catch {
      return NextResponse.json(
        { success: false, error: '업로드된 파일을 찾을 수 없습니다.' },
        { status: 400 }
      );
    }

    if ((head.ContentLength ?? 0) > MAX_FILE_SIZE) {
      await r2Client.send(new DeleteObjectCommand({ Bucket: bucketName, Key: key }));
      return NextResponse.json(
        { success: false, error: '파일 크기는 10MB를 초과할 수 없습니다.' },
        { status: 400 }
      );
    }

    // 2. 새 파일을 제외한 기존 파일 삭제
    const list = await r2Client.send(
      new ListObjectsV2Command({
        Bucket: bucketName,
        Prefix: prefix,
      })
    );

    for (const item of list.Contents ?? []) {
      if (item.Key && item.Key !== key) {
        await r2Client.send(
          new DeleteObjectCommand({
            Bucket: bucketName,
            Key: item.Key,
          })
        );
      }
    }

    // 3. 업로드된 파일 정보 반환
    const fileName = key.slice(prefix.length);
    const fileSizeInMB = ((head.ContentLength ?? 0) / (1024 * 1024)).toFixed(2);
    const updatedAt = new Date().toLocaleDateString('ko-KR', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).replace(/\. /g, '.').replace(/\.$/, '');

    const encodedKey = key.split('/').map(encodeURIComponent).join('/');
    const fileUrl = `${publicDomain}/${encodedKey}`;

    return NextResponse.json({
      success: true,
      data: {
        name: fileName,
        size: `${fileSizeInMB} MB`,
        updatedAt,
        url: fileUrl,
        key,
      },
    });
  } catch (error) {
    console.error('파일 업로드 완료 처리 오류:', error);
    return NextResponse.json(
      { success: false, error: '파일 업로드에 실패했습니다.' },
      { status: 500 }
    );
  }
}