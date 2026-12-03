declare module 'archiver' {
  import { Transform } from 'node:stream';
  interface ZipArchive extends Transform {
    append(data: Buffer, metadata: {name:string; type?:'directory'}): this;
    file(path: string, metadata: {name:string}): this;
    finalize(): Promise<void>;
    abort(): this;
  }
  export default function archiver(format:'zip',options:{zlib:{level:number}}): ZipArchive;
}
