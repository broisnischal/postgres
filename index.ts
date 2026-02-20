import { randomUUIDv5 } from "bun";
import { db } from "./db";
import { users } from "./schema";
import { count, eq } from "drizzle-orm";
import { inet, pgTable } from "drizzle-orm/pg-core";

const data = await db.select().from(users);

const uuid = crypto.randomUUID()

const createdUser1 = await db.insert(users).values({
    name: uuid,
    email: "nischaldahal01395@gmail.com",
    password: "password",
}).returning();

const createdUser2 = await db.insert(users).values({
    name: uuid + "2",
    email: "nischaldahal01395@gmail.com2",
    password: "password",
}).returning();


const data2 = await db.select().from(users);

const usercount = await db.select({ count: count() }).from(users);


// for (let i = 0; i < (usercount[0]?.count || 0); i++) {
//     const createdUser = await db.select().from(users).where(eq(users.id, i + 1));
//     console.log(createdUser)
// } 


while (true) {
    const res = await db.select().from(users);
    const ip = await db.$client.query("SELECT inet_server_addr() AS ip");
    console.log(res, ip)
}
