import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFParse } from 'pdf-parse';
import { createWorker, PSM } from 'tesseract.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { imageSize } from 'image-size';
import { punchGrid } from './punch-grid.js';
import { ApiError, badRequest } from '../../utils/errors.js';
import { csvRows, MAX_ROWS, pageRows, punchReportRows, type RawRow } from './attendance-sheet.js';

const MAX_PIXELS = 40_000_000;
const csvTypes = new Set(['text/csv', 'application/csv', 'application/vnd.ms-excel', 'text/plain']);
const imageTypes: Record<string, string> = { 'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp' };
const langPath = dirname(fileURLToPath(import.meta.resolve('@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz')));
let running = 0;

type Extracted = { rows: RawRow[]; type: 'csv'|'pdf'|'image'; review: boolean };

export async function extractSheet(buffer: Buffer, mime: string, month: string | undefined, mapping: Record<string,string>): Promise<Extracted> {
  const pdf = buffer.subarray(0,5).toString() === '%PDF-';
  if (!buffer.length) throw badRequest('Choose a non-empty file.');
  if (csvTypes.has(mime)) {
    if (pdf || buffer.includes(0) || !buffer.toString('utf8',0,2048).match(/[,;\t]/)) throw badRequest('Choose a CSV with column headings.');
    let input: string;
    try { input = new TextDecoder('utf-8',{fatal:true}).decode(buffer); }
    catch { throw badRequest('Save the sheet as UTF-8 CSV and try again.'); }
    return {type:'csv',rows:csvRows(input,month,mapping),review:false};
  }
  if (pdf !== (mime === 'application/pdf') || (!pdf && !Object.hasOwn(imageTypes,mime)))
    throw badRequest('The uploaded file does not match a supported file type.');
  if (running >= 2) throw new ApiError(429,'EXTRACTION_BUSY','Two documents are already processing. Try again shortly.');
  running++;
  let parser: PDFParse | undefined;
  let worker: ReturnType<typeof createWorker> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const deadline = new Promise<never>((_,reject)=>{
    timer = setTimeout(()=>{ stopped = true; reject(badRequest('Extraction timed out. Split the document into smaller files.')); },60_000);
  });
  const read = async (png:Buffer) => {
    if (stopped) throw badRequest('Extraction timed out.');
    worker ??= createWorker('eng',1,{langPath,cacheMethod:'none',errorHandler:()=>{}});
    const engine = await worker;
    await engine.setParameters({tessedit_pageseg_mode:PSM.SINGLE_BLOCK});
    return (await engine.recognize(png)).data.text;
  };
  async function extract():Promise<Extracted> {
    if (!pdf) {
      const size = imageSize(buffer);
      if (size.type !== imageTypes[mime]) throw badRequest('Image contents do not match the selected file type.');
      if (size.width*size.height > MAX_PIXELS) throw badRequest('Image resolution exceeds 40 megapixels.');
      const image = await loadImage(buffer);
      const canvas = createCanvas(image.width,image.height);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'white';
      ctx.fillRect(0,0,image.width,image.height);
      ctx.drawImage(image,0,0);
      const rows = pageRows(await read(await canvas.encode('png')),month);
      return {type:'image',rows,review:true};
    }
    parser = new PDFParse({data:buffer,maxImageSize:MAX_PIXELS,canvasMaxAreaInBytes:MAX_PIXELS*4});
    const {total} = await parser.getInfo();
    if (total > 50) throw badRequest('PDF files are limited to 50 pages.');
    const info = await parser.getInfo({parsePageInfo:true});
    const pages = (await parser.getText()).pages;
    const rows: RawRow[] = [];
    let review = false;
    if (pages.length !== total) throw badRequest('Could not read every PDF page. Split the file and retry.');
    for (const page of pages) {
      if (stopped) throw badRequest('Extraction timed out.');
      const punchReport = /Monthly Attendance Report with \(In\\Out\) Time/i.test(page.text)
        && /Emp Code\s+Emp Name/i.test(page.text);
      // Punch-machine PDFs have a visual grid but a line-oriented text layer.
      // Always use the dedicated parser for this report signature; the generic
      // parser otherwise creates one invalid row per clock token.
      if (punchReport) {
        // Never turn missing punches into a shifted sequence of dates. The
        // text-only parser cannot recover the original cell boundaries.
        const grid = await punchGrid(buffer,page.num,month);
        rows.push(...grid.map(r=>({...r,rowNumber:rows.length+r.rowNumber})));
        continue;
      }
      let parsed = pageRows(page.text,month);
      if (!punchReport && !parsed.some(r=>r.date)) parsed = punchReportRows(page.text,month);
      if (!parsed.some(r=>r.date)) {
        const size = info.pages.find(p=>p.pageNumber===page.num);
        if (!size || size.width*size.height*4 > MAX_PIXELS) throw badRequest('PDF page resolution is too large.');
        const shot = await parser.getScreenshot({partial:[page.num],scale:2,imageBuffer:true,imageDataUrl:false});
        parsed = pageRows(await read(Buffer.from(shot.pages[0].data)),month);
        review = true;
      }
      if (!parsed.length) throw badRequest('No attendance found on page '+page.num+'. Remove blank pages or upload a clearer scan.');
      for (const row of parsed) rows.push({...row,rowNumber:rows.length+1});
      if (rows.length>MAX_ROWS) throw badRequest('Imports are limited to 2,000 rows.');
    }
    return {type:'pdf',rows,review};
  }
  try {
    return await Promise.race([extract(),deadline]);
  } catch (error) {
    console.error('Attendance extraction failure', error);
    if (error instanceof ApiError) throw error;
    throw badRequest('The document could not be read. Try a clear scan or the CSV template.');
  } finally {
    stopped = true;
    clearTimeout(timer);
    running--;
    if (worker) void worker.then(w=>w.terminate()).catch(()=>{});
    if (parser) await parser.destroy().catch(()=>{});
  }
}
