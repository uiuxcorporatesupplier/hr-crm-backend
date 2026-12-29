import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { badRequest } from '../../utils/errors.js';
import type { RawRow } from './attendance-sheet.js';

export async function punchGrid(buffer:Buffer, pageNumber:number, month?:string):Promise<RawRow[]> {
  const task=getDocument({data:new Uint8Array(buffer)});
  try {
    const doc=await task.promise;
    const page=await doc.getPage(pageNumber);
    const content=await page.getTextContent();
    const items=content.items.flatMap(i=>'str' in i && i.str.trim()?[{s:i.str.trim(),x:i.transform[4],y:i.transform[5]}]:[]);
    const period=items.map(i=>i.s).join(' ').match(/Period of\s*:\s*\d{2}\/(\d{2})\/(\d{4})/i);
    const selected=period?`${period[2]}-${period[1]}`:month;
    if(!selected)throw badRequest('Attendance month could not be read.');
    const first=items.find(i=>i.s==='1' && items.some(j=>j.s==='2'&&Math.abs(j.y-i.y)<1));
    if(!first)throw badRequest('Day headings could not be read.');
    const days=items.filter(i=>Math.abs(i.y-first.y)<1&&/^\d+$/.test(i.s)).sort((a,b)=>a.x-b.x);
    const employees=items.filter(i=>i.y<first.y&&i.x<first.x-30&&/^\d+$/.test(i.s)).sort((a,b)=>b.y-a.y);
    if(!employees.length||days.length<28)throw badRequest('Incomplete monthly table.');
    const rows:RawRow[]=[];
    employees.forEach((emp,index)=>{
      const bottom=employees[index+1]?.y??emp.y-(employees[index-1]?.y-emp.y||20);
      const band=items.filter(i=>i.y<=emp.y+2&&i.y>bottom+2);
      const name=band.filter(i=>i.x>emp.x+5&&i.x<first.x-10).sort((a,b)=>b.y-a.y||a.x-b.x).map(i=>i.s).join(' ');
      days.forEach((day,d)=>{
        const left=d?(days[d-1].x+day.x)/2:day.x-10;
        const right=days[d+1]?(day.x+days[d+1].x)/2:day.x+15;
        const cell=band.filter(i=>i.x>=left&&i.x<right).sort((a,b)=>b.y-a.y).map(i=>i.s);
        const raw=cell.join(' ');
        const times=cell.filter(s=>/^\d{1,2}:\d{2}$/.test(s));
        rows.push({rowNumber:rows.length+1,employeeId:emp.s,employeeName:name,date:`${selected}-${day.s.padStart(2,'0')}`,status:times.length?'present':raw==='NA'||!raw?'absent':raw,checkIn:times[0],checkOut:times[1],remarks:raw==='NA'?'Original machine status: NA':!raw?'Original machine cell: blank':undefined});
      });
    });
    return rows;
  } finally {await task.destroy();}
}
