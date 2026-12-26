// Xray gRPC API 的托管子集。
#[derive(Clone, prost::Message)]
pub struct Query {
    #[prost(string, tag = "1")]
    pub pattern: String,
    #[prost(bool, tag = "2")]
    pub reset: bool,
}
#[derive(Clone, prost::Message)]
pub struct Counter {
    #[prost(string, tag = "1")]
    pub name: String,
    #[prost(int64, tag = "2")]
    pub value: i64,
}
#[derive(Clone, prost::Message)]
pub struct Counters {
    #[prost(message, repeated, tag = "1")]
    pub stat: Vec<Counter>,
}
#[derive(Clone, prost::Message)]
pub struct Source {
    #[prost(string, tag = "1")]
    pub ip: String,
}
#[derive(Clone, prost::Message)]
pub struct Online {
    #[prost(string, tag = "1")]
    pub email: String,
    #[prost(message, repeated, tag = "2")]
    pub ips: Vec<Source>,
}
#[derive(Clone, prost::Message)]
pub struct OnlineList {
    #[prost(message, repeated, tag = "1")]
    pub users: Vec<Online>,
}
#[derive(Clone, prost::Message)]
pub struct Typed {
    #[prost(string, tag = "1")]
    pub r#type: String,
    #[prost(bytes, tag = "2")]
    pub value: Vec<u8>,
}
#[derive(Clone, prost::Message)]
pub struct SingleCredential {
    #[prost(string, tag = "1")]
    pub credential: String,
}
#[derive(Clone, prost::Message)]
pub struct TrojanAccount {
    #[prost(string, tag = "1")]
    pub password: String,
}
#[derive(Clone, PartialEq, prost::Message)]
pub struct ShadowsocksAccount {
    #[prost(string, tag = "1")]
    pub password: String,
    #[prost(int32, tag = "2")]
    pub cipher_type: i32,
    #[prost(bool, tag = "3")]
    pub iv_check: bool,
}
#[derive(Clone, prost::Message)]
pub struct Ss2022Account {
    #[prost(string, tag = "1")]
    pub key: String,
}
#[derive(Clone, prost::Message)]
pub struct HysteriaAccount {
    #[prost(string, tag = "1")]
    pub auth: String,
}
#[derive(Clone, prost::Message)]
pub struct Account {
    #[prost(string, tag = "1")]
    pub id: String,
    #[prost(string, tag = "2")]
    pub flow: String,
    #[prost(string, tag = "3")]
    pub encryption: String,
}
#[derive(Clone, prost::Message)]
pub struct User {
    #[prost(uint32, tag = "1")]
    pub level: u32,
    #[prost(string, tag = "2")]
    pub email: String,
    #[prost(message, optional, tag = "3")]
    pub account: Option<Typed>,
}
#[derive(Clone, prost::Message)]
pub struct Users {
    #[prost(message, repeated, tag = "1")]
    pub users: Vec<User>,
}
#[derive(Clone, prost::Message)]
pub struct Lookup {
    #[prost(string, tag = "1")]
    pub tag: String,
    #[prost(string, tag = "2")]
    pub email: String,
}
#[derive(Clone, prost::Message)]
pub struct Alter {
    #[prost(string, tag = "1")]
    pub tag: String,
    #[prost(message, optional, tag = "2")]
    pub operation: Option<Typed>,
}
#[derive(Clone, prost::Message)]
pub struct Add {
    #[prost(message, optional, tag = "1")]
    pub user: Option<User>,
}
#[derive(Clone, prost::Message)]
pub struct Remove {
    #[prost(string, tag = "1")]
    pub email: String,
}
