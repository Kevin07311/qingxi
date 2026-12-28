import pg from 'pg';
export interface Result<T=Record<string,any>> { rows:T[];rowCount:number; }
export interface Connection { query<T=Record<string,any>>(sql:string,values?:any[]):Promise<Result<T>>;release():void; }
export interface Database { query<T=Record<string,any>>(sql:string,values?:any[]):Promise<Result<T>>;connect():Promise<Connection>;end():Promise<void>; }
export function postgres(url:string):Database { return new pg.Pool({connectionString:url,max:5,connectionTimeoutMillis:10000,idleTimeoutMillis:10000}) as unknown as Database; }
export async function transaction<T>(db:Database,run:(connection:Connection)=>Promise<T>):Promise<T> { const c=await db.connect();try{await c.query('BEGIN');const value=await run(c);await c.query('COMMIT');return value;}catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();} }
