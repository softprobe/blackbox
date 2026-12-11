//! Google CEL subset compiler, static validator, and runtime evaluator for
//! unified `arex.test-case/v1` assertions (`CaseAssertionEvaluator`) and compare diff filters.

use chrono::{DateTime, NaiveDateTime};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::net::IpAddr;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CelAssertionSpec {
    #[serde(default)]
    pub id: String,
    pub expression: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CelAssertionOutcome {
    pub id: String,
    pub passed: bool,
    pub expression: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct OutboundCallObservation {
    pub category: String,
    pub operation_name: String,
    pub request_body: String,
    pub attributes: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Default)]
pub struct AssertionEvalContext {
    pub status: i64,
    pub headers: BTreeMap<String, String>,
    pub body_raw: String,
    pub baseline_status: Option<i64>,
    pub baseline_headers: BTreeMap<String, String>,
    pub baseline_body_raw: Option<String>,
    pub calls: Vec<OutboundCallObservation>,
}

const CASE_ASSERTION_ROOT_VARS: &[&str] = &[
    "status", "headers", "body", "bodyRaw", "response", "baseline", "calls", "math",
];

const DIFF_FILTER_ROOT_VARS: &[&str] = &[
    "base",
    "test",
    "left",
    "right",
    "path",
    "pointer",
    "fieldName",
    "time_tolerance_ms",
    "math",
];

#[derive(Debug, Clone, PartialEq)]
enum CelVal {
    Null,
    Bool(bool),
    Int(i64),
    Double(f64),
    Str(String),
    List(Vec<CelVal>),
    Map(BTreeMap<String, CelVal>),
}

impl CelVal {
    fn from_json(v: &Value) -> Self {
        match v {
            Value::Null => Self::Null,
            Value::Bool(b) => Self::Bool(*b),
            Value::Number(n) => {
                if let Some(i) = n.as_i64() {
                    Self::Int(i)
                } else if let Some(u) = n.as_u64() {
                    i64::try_from(u)
                        .map(Self::Int)
                        .unwrap_or_else(|_| Self::Double(u as f64))
                } else {
                    Self::Double(n.as_f64().unwrap_or(0.0))
                }
            }
            Value::String(s) => Self::Str(s.clone()),
            Value::Array(arr) => Self::List(arr.iter().map(Self::from_json).collect()),
            Value::Object(map) => Self::Map(
                map.iter()
                    .map(|(k, val)| (k.clone(), Self::from_json(val)))
                    .collect(),
            ),
        }
    }

    fn as_f64(&self) -> Option<f64> {
        match self {
            Self::Int(i) => Some(*i as f64),
            Self::Double(f) => Some(*f),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
enum Token {
    Ident(String),
    Int(i64),
    Double(f64),
    Str(String),
    LParen,
    RParen,
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Dot,
    Comma,
    Colon,
    Question,
    Bang,
    Plus,
    Minus,
    Star,
    Slash,
    Percent,
    EqEq,
    NotEq,
    Lt,
    LtEq,
    Gt,
    GtEq,
    AndAnd,
    OrOr,
}

#[derive(Debug, Clone)]
pub enum CelExpr {
    Null,
    Bool(bool),
    Int(i64),
    Double(f64),
    Str(String),
    Ident(String),
    List(Vec<CelExpr>),
    Map(Vec<(CelExpr, CelExpr)>),
    Unary {
        op: UnaryOp,
        expr: Box<CelExpr>,
    },
    Binary {
        op: BinaryOp,
        left: Box<CelExpr>,
        right: Box<CelExpr>,
    },
    Ternary {
        cond: Box<CelExpr>,
        then_expr: Box<CelExpr>,
        else_expr: Box<CelExpr>,
    },
    Member {
        target: Box<CelExpr>,
        field: String,
    },
    Index {
        target: Box<CelExpr>,
        index: Box<CelExpr>,
    },
    Call {
        target: Option<Box<CelExpr>>,
        name: String,
        args: Vec<CelExpr>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnaryOp {
    Not,
    Neg,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryOp {
    Or,
    And,
    Eq,
    NotEq,
    Lt,
    LtEq,
    Gt,
    GtEq,
    In,
    Add,
    Sub,
    Mul,
    Div,
    Rem,
}

pub fn validate_case_assertion(expression: &str) -> Result<(), String> {
    let ast = parse_cel(expression)?;
    validate_ast(&ast, CASE_ASSERTION_ROOT_VARS)
}

pub fn validate_diff_filter_expression(expression: &str) -> Result<(), String> {
    let ast = parse_cel(expression)?;
    validate_ast(&ast, DIFF_FILTER_ROOT_VARS)
}

pub fn evaluate_case_assertions(
    assertions: &[CelAssertionSpec],
    ctx: &AssertionEvalContext,
) -> Vec<CelAssertionOutcome> {
    if assertions.is_empty() {
        return Vec::new();
    }
    let vars = build_case_vars(ctx);
    let mut results = Vec::with_capacity(assertions.len());
    for (idx, item) in assertions.iter().enumerate() {
        let id = if item.id.trim().is_empty() {
            format!("assert-{}", idx + 1)
        } else {
            item.id.trim().to_string()
        };
        let expr_str = item.expression.trim();
        if expr_str.is_empty() {
            results.push(CelAssertionOutcome {
                id,
                passed: false,
                expression: item.expression.clone(),
                message: item.message.clone(),
                error: Some("Assertion expression must not be blank".to_string()),
            });
            continue;
        }
        let outcome = match parse_cel(expr_str).and_then(|ast| {
            validate_ast(&ast, CASE_ASSERTION_ROOT_VARS)?;
            eval_expr(&ast, &vars, Some(ctx))
        }) {
            Ok(CelVal::Bool(passed)) => CelAssertionOutcome {
                id,
                passed,
                expression: item.expression.clone(),
                message: item.message.clone(),
                error: None,
            },
            Ok(other) => CelAssertionOutcome {
                id,
                passed: false,
                expression: item.expression.clone(),
                message: item.message.clone(),
                error: Some(format!(
                    "Expression evaluated to non-boolean value: {other:?}"
                )),
            },
            Err(err) => CelAssertionOutcome {
                id,
                passed: false,
                expression: item.expression.clone(),
                message: item.message.clone(),
                error: Some(err),
            },
        };
        results.push(outcome);
    }
    results
}

pub fn evaluate_diff_filter(
    expression: &str,
    base: &Value,
    test: &Value,
    path: &str,
) -> Result<bool, String> {
    evaluate_diff_filter_with_tolerance(expression, base, test, path, 60_000)
}

pub fn evaluate_diff_filter_with_tolerance(
    expression: &str,
    base: &Value,
    test: &Value,
    raw_path: &str,
    time_tolerance_ms: i64,
) -> Result<bool, String> {
    let ast = parse_cel(expression)?;
    validate_ast(&ast, DIFF_FILTER_ROOT_VARS)?;
    let dot_path = raw_path
        .trim()
        .strip_prefix("$.")
        .or_else(|| raw_path.trim().strip_prefix('/'))
        .unwrap_or(raw_path.trim())
        .replace('/', ".");
    let pointer = format!("/{}", dot_path.replace('.', "/"));
    let field_name = dot_path
        .rsplit('.')
        .next()
        .unwrap_or(&dot_path)
        .split('[')
        .next()
        .unwrap_or(&dot_path)
        .to_string();

    let mut vars = BTreeMap::new();
    let left_val = CelVal::from_json(base);
    let right_val = CelVal::from_json(test);
    vars.insert("base".to_string(), left_val.clone());
    vars.insert("left".to_string(), left_val);
    vars.insert("test".to_string(), right_val.clone());
    vars.insert("right".to_string(), right_val);
    vars.insert("path".to_string(), CelVal::Str(dot_path));
    vars.insert("pointer".to_string(), CelVal::Str(pointer));
    vars.insert("fieldName".to_string(), CelVal::Str(field_name));
    vars.insert(
        "time_tolerance_ms".to_string(),
        CelVal::Int(time_tolerance_ms),
    );
    vars.insert("math".to_string(), CelVal::Map(BTreeMap::new()));
    match eval_expr(&ast, &vars, None)? {
        CelVal::Bool(b) => Ok(b),
        other => Err(format!("diff filter evaluated to non-bool: {other:?}")),
    }
}

fn build_case_vars(ctx: &AssertionEvalContext) -> BTreeMap<String, CelVal> {
    let headers_val = CelVal::Map(
        ctx.headers
            .iter()
            .map(|(k, v)| (k.clone(), CelVal::Str(v.clone())))
            .collect(),
    );
    let parsed_body = parse_json_or_empty_map(&ctx.body_raw);
    let mut resp_map = BTreeMap::new();
    resp_map.insert("status".to_string(), CelVal::Int(ctx.status));
    resp_map.insert("headers".to_string(), headers_val.clone());
    resp_map.insert("bodyRaw".to_string(), CelVal::Str(ctx.body_raw.clone()));
    resp_map.insert("body".to_string(), parsed_body.clone());

    let mut base_map = BTreeMap::new();
    base_map.insert(
        "status".to_string(),
        ctx.baseline_status.map(CelVal::Int).unwrap_or(CelVal::Null),
    );
    base_map.insert(
        "headers".to_string(),
        CelVal::Map(
            ctx.baseline_headers
                .iter()
                .map(|(k, v)| (k.clone(), CelVal::Str(v.clone())))
                .collect(),
        ),
    );
    let base_raw = ctx.baseline_body_raw.clone().unwrap_or_default();
    base_map.insert("bodyRaw".to_string(), CelVal::Str(base_raw.clone()));
    base_map.insert("body".to_string(), parse_json_or_empty_map(&base_raw));

    let calls_list: Vec<CelVal> = ctx
        .calls
        .iter()
        .map(|c| {
            let mut m = BTreeMap::new();
            m.insert("category".to_string(), CelVal::Str(c.category.clone()));
            m.insert(
                "operationName".to_string(),
                CelVal::Str(c.operation_name.clone()),
            );
            m.insert("bodyRaw".to_string(), CelVal::Str(c.request_body.clone()));
            m.insert("body".to_string(), parse_json_or_empty_map(&c.request_body));
            m.insert(
                "attributes".to_string(),
                CelVal::Map(
                    c.attributes
                        .iter()
                        .map(|(k, v)| (k.clone(), CelVal::from_json(v)))
                        .collect(),
                ),
            );
            CelVal::Map(m)
        })
        .collect();

    let mut vars = BTreeMap::new();
    vars.insert("status".to_string(), CelVal::Int(ctx.status));
    vars.insert("headers".to_string(), headers_val);
    vars.insert("bodyRaw".to_string(), CelVal::Str(ctx.body_raw.clone()));
    vars.insert("body".to_string(), parsed_body);
    vars.insert("response".to_string(), CelVal::Map(resp_map));
    vars.insert("baseline".to_string(), CelVal::Map(base_map));
    vars.insert("calls".to_string(), CelVal::List(calls_list));
    vars.insert("math".to_string(), CelVal::Map(BTreeMap::new()));
    vars
}

fn parse_json_or_empty_map(raw: &str) -> CelVal {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return CelVal::Map(BTreeMap::new());
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(Value::Null) | Err(_) => CelVal::Map(BTreeMap::new()),
        Ok(v) => CelVal::from_json(&v),
    }
}

fn tokenize(input: &str) -> Result<Vec<Token>, String> {
    let chars: Vec<char> = input.chars().collect();
    let mut i = 0;
    let mut out = Vec::new();

    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        match ch {
            '(' => {
                out.push(Token::LParen);
                i += 1;
            }
            ')' => {
                out.push(Token::RParen);
                i += 1;
            }
            '[' => {
                out.push(Token::LBracket);
                i += 1;
            }
            ']' => {
                out.push(Token::RBracket);
                i += 1;
            }
            '{' => {
                out.push(Token::LBrace);
                i += 1;
            }
            '}' => {
                out.push(Token::RBrace);
                i += 1;
            }
            '.' => {
                out.push(Token::Dot);
                i += 1;
            }
            ',' => {
                out.push(Token::Comma);
                i += 1;
            }
            ':' => {
                out.push(Token::Colon);
                i += 1;
            }
            '?' => {
                out.push(Token::Question);
                i += 1;
            }
            '+' => {
                out.push(Token::Plus);
                i += 1;
            }
            '-' => {
                out.push(Token::Minus);
                i += 1;
            }
            '*' => {
                out.push(Token::Star);
                i += 1;
            }
            '/' => {
                out.push(Token::Slash);
                i += 1;
            }
            '%' => {
                out.push(Token::Percent);
                i += 1;
            }
            '=' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    if i + 2 < chars.len() && chars[i + 2] == '=' {
                        return Err("invalid operator `===` in CEL expression".to_string());
                    }
                    out.push(Token::EqEq);
                    i += 2;
                } else {
                    return Err("unexpected single `=` in CEL expression".to_string());
                }
            }
            '!' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    if i + 2 < chars.len() && chars[i + 2] == '=' {
                        return Err("invalid operator `!==` in CEL expression".to_string());
                    }
                    out.push(Token::NotEq);
                    i += 2;
                } else {
                    out.push(Token::Bang);
                    i += 1;
                }
            }
            '<' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    out.push(Token::LtEq);
                    i += 2;
                } else {
                    out.push(Token::Lt);
                    i += 1;
                }
            }
            '>' => {
                if i + 1 < chars.len() && chars[i + 1] == '=' {
                    out.push(Token::GtEq);
                    i += 2;
                } else {
                    out.push(Token::Gt);
                    i += 1;
                }
            }
            '&' => {
                if i + 1 < chars.len() && chars[i + 1] == '&' {
                    out.push(Token::AndAnd);
                    i += 2;
                } else {
                    return Err("unexpected single `&` in CEL expression".to_string());
                }
            }
            '|' => {
                if i + 1 < chars.len() && chars[i + 1] == '|' {
                    out.push(Token::OrOr);
                    i += 2;
                } else {
                    return Err("unexpected single `|` in CEL expression".to_string());
                }
            }
            '"' | '\'' => {
                let quote = ch;
                i += 1;
                let mut s = String::new();
                let mut closed = false;
                while i < chars.len() {
                    let c = chars[i];
                    if c == '\\' {
                        i += 1;
                        if i >= chars.len() {
                            return Err(
                                "unterminated escape sequence in string literal".to_string()
                            );
                        }
                        let esc = match chars[i] {
                            'n' => '\n',
                            'r' => '\r',
                            't' => '\t',
                            '\\' => '\\',
                            '\'' => '\'',
                            '"' => '"',
                            other => other,
                        };
                        s.push(esc);
                        i += 1;
                        continue;
                    }
                    if c == quote {
                        closed = true;
                        i += 1;
                        break;
                    }
                    s.push(c);
                    i += 1;
                }
                if !closed {
                    return Err("unterminated string literal in CEL expression".to_string());
                }
                out.push(Token::Str(s));
            }
            c if c.is_ascii_digit() => {
                let start = i;
                let mut has_dot = false;
                while i < chars.len()
                    && (chars[i].is_ascii_digit()
                        || (!has_dot
                            && chars[i] == '.'
                            && i + 1 < chars.len()
                            && chars[i + 1].is_ascii_digit()))
                {
                    if chars[i] == '.' {
                        has_dot = true;
                    }
                    i += 1;
                }
                let raw: String = chars[start..i].iter().collect();
                if has_dot {
                    let f: f64 = raw
                        .parse()
                        .map_err(|_| format!("invalid float literal `{raw}`"))?;
                    out.push(Token::Double(f));
                } else {
                    let n: i64 = raw
                        .parse()
                        .map_err(|_| format!("invalid integer literal `{raw}`"))?;
                    out.push(Token::Int(n));
                }
            }
            c if c.is_ascii_alphabetic() || c == '_' => {
                let start = i;
                while i < chars.len() && (chars[i].is_ascii_alphanumeric() || chars[i] == '_') {
                    i += 1;
                }
                let ident: String = chars[start..i].iter().collect();
                out.push(Token::Ident(ident));
            }
            other => {
                return Err(format!("unexpected character `{other}` in CEL expression"));
            }
        }
    }
    Ok(out)
}

struct Parser {
    tokens: Vec<Token>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<Token> {
        let tok = self.tokens.get(self.pos).cloned();
        if tok.is_some() {
            self.pos += 1;
        }
        tok
    }

    fn expect(&mut self, expected: &Token) -> Result<(), String> {
        match self.next() {
            Some(ref t) if t == expected => Ok(()),
            other => Err(format!("expected {expected:?}, found {other:?}")),
        }
    }

    fn parse_expr(&mut self) -> Result<CelExpr, String> {
        let cond = self.parse_or()?;
        if self.peek() == Some(&Token::Question) {
            self.next();
            let then_expr = self.parse_expr()?;
            self.expect(&Token::Colon)?;
            let else_expr = self.parse_expr()?;
            return Ok(CelExpr::Ternary {
                cond: Box::new(cond),
                then_expr: Box::new(then_expr),
                else_expr: Box::new(else_expr),
            });
        }
        Ok(cond)
    }

    fn parse_or(&mut self) -> Result<CelExpr, String> {
        let mut left = self.parse_and()?;
        while self.peek() == Some(&Token::OrOr) {
            self.next();
            let right = self.parse_and()?;
            left = CelExpr::Binary {
                op: BinaryOp::Or,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<CelExpr, String> {
        let mut left = self.parse_rel()?;
        while self.peek() == Some(&Token::AndAnd) {
            self.next();
            let right = self.parse_rel()?;
            left = CelExpr::Binary {
                op: BinaryOp::And,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_rel(&mut self) -> Result<CelExpr, String> {
        let mut left = self.parse_add()?;
        loop {
            let op = match self.peek() {
                Some(Token::EqEq) => BinaryOp::Eq,
                Some(Token::NotEq) => BinaryOp::NotEq,
                Some(Token::Lt) => BinaryOp::Lt,
                Some(Token::LtEq) => BinaryOp::LtEq,
                Some(Token::Gt) => BinaryOp::Gt,
                Some(Token::GtEq) => BinaryOp::GtEq,
                Some(Token::Ident(s)) if s == "in" => BinaryOp::In,
                _ => break,
            };
            self.next();
            let right = self.parse_add()?;
            left = CelExpr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_add(&mut self) -> Result<CelExpr, String> {
        let mut left = self.parse_mul()?;
        loop {
            let op = match self.peek() {
                Some(Token::Plus) => BinaryOp::Add,
                Some(Token::Minus) => BinaryOp::Sub,
                _ => break,
            };
            self.next();
            let right = self.parse_mul()?;
            left = CelExpr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_mul(&mut self) -> Result<CelExpr, String> {
        let mut left = self.parse_unary()?;
        loop {
            let op = match self.peek() {
                Some(Token::Star) => BinaryOp::Mul,
                Some(Token::Slash) => BinaryOp::Div,
                Some(Token::Percent) => BinaryOp::Rem,
                _ => break,
            };
            self.next();
            let right = self.parse_unary()?;
            left = CelExpr::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            };
        }
        Ok(left)
    }

    fn parse_unary(&mut self) -> Result<CelExpr, String> {
        match self.peek() {
            Some(Token::Bang) => {
                self.next();
                Ok(CelExpr::Unary {
                    op: UnaryOp::Not,
                    expr: Box::new(self.parse_unary()?),
                })
            }
            Some(Token::Minus) => {
                self.next();
                Ok(CelExpr::Unary {
                    op: UnaryOp::Neg,
                    expr: Box::new(self.parse_unary()?),
                })
            }
            _ => self.parse_postfix(),
        }
    }

    fn parse_postfix(&mut self) -> Result<CelExpr, String> {
        let mut expr = self.parse_primary()?;
        loop {
            match self.peek() {
                Some(Token::Dot) => {
                    self.next();
                    let Some(Token::Ident(name)) = self.next() else {
                        return Err("expected identifier after `.`".to_string());
                    };
                    if self.peek() == Some(&Token::LParen) {
                        self.next();
                        let args = self.parse_arg_list(Token::RParen)?;
                        expr = CelExpr::Call {
                            target: Some(Box::new(expr)),
                            name,
                            args,
                        };
                    } else {
                        expr = CelExpr::Member {
                            target: Box::new(expr),
                            field: name,
                        };
                    }
                }
                Some(Token::LBracket) => {
                    self.next();
                    let index = self.parse_expr()?;
                    self.expect(&Token::RBracket)?;
                    expr = CelExpr::Index {
                        target: Box::new(expr),
                        index: Box::new(index),
                    };
                }
                _ => break,
            }
        }
        Ok(expr)
    }

    fn parse_primary(&mut self) -> Result<CelExpr, String> {
        match self.next() {
            Some(Token::Int(n)) => Ok(CelExpr::Int(n)),
            Some(Token::Double(f)) => Ok(CelExpr::Double(f)),
            Some(Token::Str(s)) => Ok(CelExpr::Str(s)),
            Some(Token::Ident(id)) => {
                if id == "true" {
                    return Ok(CelExpr::Bool(true));
                }
                if id == "false" {
                    return Ok(CelExpr::Bool(false));
                }
                if id == "null" {
                    return Ok(CelExpr::Null);
                }
                if self.peek() == Some(&Token::LParen) {
                    self.next();
                    let args = self.parse_arg_list(Token::RParen)?;
                    Ok(CelExpr::Call {
                        target: None,
                        name: id,
                        args,
                    })
                } else {
                    Ok(CelExpr::Ident(id))
                }
            }
            Some(Token::LParen) => {
                let inner = self.parse_expr()?;
                self.expect(&Token::RParen)?;
                Ok(inner)
            }
            Some(Token::LBracket) => {
                let items = self.parse_arg_list(Token::RBracket)?;
                Ok(CelExpr::List(items))
            }
            Some(Token::LBrace) => {
                let mut pairs = Vec::new();
                if self.peek() == Some(&Token::RBrace) {
                    self.next();
                    return Ok(CelExpr::Map(pairs));
                }
                loop {
                    let k = self.parse_expr()?;
                    self.expect(&Token::Colon)?;
                    let v = self.parse_expr()?;
                    pairs.push((k, v));
                    if self.peek() == Some(&Token::Comma) {
                        self.next();
                        if self.peek() == Some(&Token::RBrace) {
                            self.next();
                            break;
                        }
                    } else {
                        self.expect(&Token::RBrace)?;
                        break;
                    }
                }
                Ok(CelExpr::Map(pairs))
            }
            other => Err(format!("unexpected token {other:?} in CEL expression")),
        }
    }

    fn parse_arg_list(&mut self, closing: Token) -> Result<Vec<CelExpr>, String> {
        let mut items = Vec::new();
        if self.peek() == Some(&closing) {
            self.next();
            return Ok(items);
        }
        loop {
            items.push(self.parse_expr()?);
            if self.peek() == Some(&Token::Comma) {
                self.next();
                if self.peek() == Some(&closing) {
                    self.next();
                    break;
                }
            } else {
                self.expect(&closing)?;
                break;
            }
        }
        Ok(items)
    }
}

pub fn parse_cel(expression: &str) -> Result<CelExpr, String> {
    let trimmed = expression.trim();
    if trimmed.is_empty() {
        return Err("CEL expression must not be blank".to_string());
    }
    let tokens = tokenize(trimmed)?;
    if tokens.is_empty() {
        return Err("CEL expression produced zero tokens".to_string());
    }
    let mut parser = Parser { tokens, pos: 0 };
    let ast = parser.parse_expr()?;
    if parser.pos < parser.tokens.len() {
        return Err(format!(
            "unexpected trailing token {:?} in CEL expression",
            parser.tokens[parser.pos]
        ));
    }
    Ok(ast)
}

fn validate_ast(expr: &CelExpr, allowed_roots: &[&str]) -> Result<(), String> {
    match expr {
        CelExpr::Null
        | CelExpr::Bool(_)
        | CelExpr::Int(_)
        | CelExpr::Double(_)
        | CelExpr::Str(_) => Ok(()),
        CelExpr::Ident(name) => {
            if allowed_roots.contains(&name.as_str()) {
                Ok(())
            } else {
                Err(format!("undeclared CEL reference `{name}`"))
            }
        }
        CelExpr::List(items) => {
            for item in items {
                validate_ast(item, allowed_roots)?;
            }
            Ok(())
        }
        CelExpr::Map(pairs) => {
            for (k, v) in pairs {
                validate_ast(k, allowed_roots)?;
                validate_ast(v, allowed_roots)?;
            }
            Ok(())
        }
        CelExpr::Unary { expr, .. } => validate_ast(expr, allowed_roots),
        CelExpr::Binary { left, right, .. } => {
            validate_ast(left, allowed_roots)?;
            validate_ast(right, allowed_roots)
        }
        CelExpr::Ternary {
            cond,
            then_expr,
            else_expr,
        } => {
            validate_ast(cond, allowed_roots)?;
            validate_ast(then_expr, allowed_roots)?;
            validate_ast(else_expr, allowed_roots)
        }
        CelExpr::Member { target, .. } => validate_ast(target, allowed_roots),
        CelExpr::Index { target, index } => {
            validate_ast(target, allowed_roots)?;
            validate_ast(index, allowed_roots)
        }
        CelExpr::Call { target, name, args } => {
            if let Some(t) = target {
                validate_ast(t, allowed_roots)?;
            } else {
                const GLOBAL_FNS: &[&str] = &[
                    "callCount",
                    "hasHeader",
                    "size",
                    "int",
                    "double",
                    "string",
                    "bool",
                    "has",
                    "matches",
                    "isUUID",
                    "isIP",
                    "isTimestamp",
                    "toTimestamp",
                    "toNumber",
                    "movedWithRun",
                ];
                if !GLOBAL_FNS.contains(&name.as_str()) {
                    return Err(format!("unknown CEL function `{name}`"));
                }
            }
            for a in args {
                validate_ast(a, allowed_roots)?;
            }
            Ok(())
        }
    }
}

fn eval_expr(
    expr: &CelExpr,
    vars: &BTreeMap<String, CelVal>,
    case_ctx: Option<&AssertionEvalContext>,
) -> Result<CelVal, String> {
    match expr {
        CelExpr::Null => Ok(CelVal::Null),
        CelExpr::Bool(b) => Ok(CelVal::Bool(*b)),
        CelExpr::Int(n) => Ok(CelVal::Int(*n)),
        CelExpr::Double(f) => Ok(CelVal::Double(*f)),
        CelExpr::Str(s) => Ok(CelVal::Str(s.clone())),
        CelExpr::Ident(name) => vars
            .get(name)
            .cloned()
            .ok_or_else(|| format!("unbound variable `{name}`")),
        CelExpr::List(items) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                out.push(eval_expr(item, vars, case_ctx)?);
            }
            Ok(CelVal::List(out))
        }
        CelExpr::Map(pairs) => {
            let mut out = BTreeMap::new();
            for (k_expr, v_expr) in pairs {
                let k = match eval_expr(k_expr, vars, case_ctx)? {
                    CelVal::Str(s) => s,
                    other => format!("{other:?}"),
                };
                out.insert(k, eval_expr(v_expr, vars, case_ctx)?);
            }
            Ok(CelVal::Map(out))
        }
        CelExpr::Unary { op, expr } => {
            let v = eval_expr(expr, vars, case_ctx)?;
            match op {
                UnaryOp::Not => match v {
                    CelVal::Bool(b) => Ok(CelVal::Bool(!b)),
                    other => Err(format!("`!` requires bool, got {other:?}")),
                },
                UnaryOp::Neg => match v {
                    CelVal::Int(i) => Ok(CelVal::Int(-i)),
                    CelVal::Double(f) => Ok(CelVal::Double(-f)),
                    other => Err(format!("unary `-` requires number, got {other:?}")),
                },
            }
        }
        CelExpr::Ternary {
            cond,
            then_expr,
            else_expr,
        } => match eval_expr(cond, vars, case_ctx)? {
            CelVal::Bool(true) => eval_expr(then_expr, vars, case_ctx),
            CelVal::Bool(false) => eval_expr(else_expr, vars, case_ctx),
            other => Err(format!("ternary condition must be bool, got {other:?}")),
        },
        CelExpr::Binary { op, left, right } => match op {
            BinaryOp::Or => {
                let l_res = eval_expr(left, vars, case_ctx);
                if matches!(l_res, Ok(CelVal::Bool(true))) {
                    return Ok(CelVal::Bool(true));
                }
                let r_res = eval_expr(right, vars, case_ctx);
                if matches!(r_res, Ok(CelVal::Bool(true))) {
                    return Ok(CelVal::Bool(true));
                }
                match (l_res, r_res) {
                    (Ok(CelVal::Bool(false)), Ok(CelVal::Bool(false))) => Ok(CelVal::Bool(false)),
                    (Err(e), _) | (_, Err(e)) => Err(e),
                    _ => Err("`||` operands must be bool".to_string()),
                }
            }
            BinaryOp::And => {
                let l_res = eval_expr(left, vars, case_ctx);
                if matches!(l_res, Ok(CelVal::Bool(false))) {
                    return Ok(CelVal::Bool(false));
                }
                let r_res = eval_expr(right, vars, case_ctx);
                if matches!(r_res, Ok(CelVal::Bool(false))) {
                    return Ok(CelVal::Bool(false));
                }
                match (l_res, r_res) {
                    (Ok(CelVal::Bool(true)), Ok(CelVal::Bool(true))) => Ok(CelVal::Bool(true)),
                    (Err(e), _) | (_, Err(e)) => Err(e),
                    _ => Err("`&&` operands must be bool".to_string()),
                }
            }
            _ => {
                let l = eval_expr(left, vars, case_ctx)?;
                let r = eval_expr(right, vars, case_ctx)?;
                eval_binary_strict(*op, l, r)
            }
        },
        CelExpr::Member { target, field } => {
            let t = eval_expr(target, vars, case_ctx)?;
            match t {
                CelVal::Map(m) => m
                    .get(field)
                    .cloned()
                    .ok_or_else(|| format!("no_such_key: `{field}`")),
                other => Err(format!("cannot select field `{field}` on {other:?}")),
            }
        }
        CelExpr::Index { target, index } => {
            let t = eval_expr(target, vars, case_ctx)?;
            let idx = eval_expr(index, vars, case_ctx)?;
            match (t, idx) {
                (CelVal::List(items), CelVal::Int(i)) => {
                    if i < 0 || (i as usize) >= items.len() {
                        Err(format!("list index {i} out of bounds"))
                    } else {
                        Ok(items[i as usize].clone())
                    }
                }
                (CelVal::Map(m), CelVal::Str(k)) => m
                    .get(&k)
                    .cloned()
                    .ok_or_else(|| format!("no_such_key: `{k}`")),
                (t_other, i_other) => Err(format!("invalid index {i_other:?} on {t_other:?}")),
            }
        }
        CelExpr::Call { target, name, args } => {
            if target.is_none() && name == "has" {
                if args.len() != 1 {
                    return Err("has() requires exactly 1 field selection argument".to_string());
                }
                return Ok(CelVal::Bool(eval_expr(&args[0], vars, case_ctx).is_ok()));
            }
            let mut eval_args = Vec::with_capacity(args.len());
            for a in args {
                eval_args.push(eval_expr(a, vars, case_ctx)?);
            }
            if let Some(target_expr) = target {
                if let CelExpr::Ident(ns) = target_expr.as_ref() {
                    if ns == "math" {
                        return eval_math_call(name, &eval_args);
                    }
                }
                let recv = eval_expr(target_expr, vars, case_ctx)?;
                eval_member_call(recv, name, &eval_args, case_ctx)
            } else {
                eval_global_call(name, &eval_args, case_ctx)
            }
        }
    }
}

fn eval_binary_strict(op: BinaryOp, l: CelVal, r: CelVal) -> Result<CelVal, String> {
    match op {
        BinaryOp::Eq => Ok(CelVal::Bool(cel_equals(&l, &r))),
        BinaryOp::NotEq => Ok(CelVal::Bool(!cel_equals(&l, &r))),
        BinaryOp::Lt | BinaryOp::LtEq | BinaryOp::Gt | BinaryOp::GtEq => {
            let ord = cel_compare(&l, &r)?;
            let res = match op {
                BinaryOp::Lt => ord.is_lt(),
                BinaryOp::LtEq => ord.is_le(),
                BinaryOp::Gt => ord.is_gt(),
                BinaryOp::GtEq => ord.is_ge(),
                _ => unreachable!(),
            };
            Ok(CelVal::Bool(res))
        }
        BinaryOp::In => match r {
            CelVal::List(items) => Ok(CelVal::Bool(items.iter().any(|x| cel_equals(&l, x)))),
            CelVal::Map(m) => match l {
                CelVal::Str(k) => Ok(CelVal::Bool(m.contains_key(&k))),
                _ => Ok(CelVal::Bool(false)),
            },
            CelVal::Str(haystack) => match l {
                CelVal::Str(needle) => Ok(CelVal::Bool(haystack.contains(&needle))),
                _ => Err("`in` on string requires string left operand".to_string()),
            },
            other => Err(format!("`in` requires list, map, or string, got {other:?}")),
        },
        BinaryOp::Add => match (&l, &r) {
            (CelVal::Int(a), CelVal::Int(b)) => Ok(CelVal::Int(a.wrapping_add(*b))),
            (CelVal::Str(a), CelVal::Str(b)) => Ok(CelVal::Str(format!("{a}{b}"))),
            (CelVal::List(a), CelVal::List(b)) => {
                let mut combined = a.clone();
                combined.extend(b.iter().cloned());
                Ok(CelVal::List(combined))
            }
            _ => match (l.as_f64(), r.as_f64()) {
                (Some(a), Some(b)) => Ok(CelVal::Double(a + b)),
                _ => Err(format!("cannot add {l:?} and {r:?}")),
            },
        },
        BinaryOp::Sub => match (&l, &r) {
            (CelVal::Int(a), CelVal::Int(b)) => Ok(CelVal::Int(a.wrapping_sub(*b))),
            _ => match (l.as_f64(), r.as_f64()) {
                (Some(a), Some(b)) => Ok(CelVal::Double(a - b)),
                _ => Err(format!("cannot subtract {r:?} from {l:?}")),
            },
        },
        BinaryOp::Mul => match (&l, &r) {
            (CelVal::Int(a), CelVal::Int(b)) => Ok(CelVal::Int(a.wrapping_mul(*b))),
            _ => match (l.as_f64(), r.as_f64()) {
                (Some(a), Some(b)) => Ok(CelVal::Double(a * b)),
                _ => Err(format!("cannot multiply {l:?} and {r:?}")),
            },
        },
        BinaryOp::Div => match (&l, &r) {
            (CelVal::Int(_), CelVal::Int(0)) => Err("division by zero".to_string()),
            (CelVal::Int(a), CelVal::Int(b)) => Ok(CelVal::Int(a / b)),
            _ => match (l.as_f64(), r.as_f64()) {
                (Some(a), Some(b)) if b != 0.0 => Ok(CelVal::Double(a / b)),
                _ => Err("invalid division".to_string()),
            },
        },
        BinaryOp::Rem => match (&l, &r) {
            (CelVal::Int(_), CelVal::Int(0)) => Err("modulo by zero".to_string()),
            (CelVal::Int(a), CelVal::Int(b)) => Ok(CelVal::Int(a % b)),
            _ => Err("`%` requires integer operands".to_string()),
        },
        BinaryOp::And | BinaryOp::Or => unreachable!(),
    }
}

fn cel_equals(a: &CelVal, b: &CelVal) -> bool {
    match (a, b) {
        (CelVal::Int(i), CelVal::Double(f)) | (CelVal::Double(f), CelVal::Int(i)) => {
            (*i as f64) == *f
        }
        _ => a == b,
    }
}

fn cel_compare(a: &CelVal, b: &CelVal) -> Result<std::cmp::Ordering, String> {
    match (a, b) {
        (CelVal::Int(x), CelVal::Int(y)) => Ok(x.cmp(y)),
        (CelVal::Str(x), CelVal::Str(y)) => Ok(x.cmp(y)),
        _ => match (a.as_f64(), b.as_f64()) {
            (Some(x), Some(y)) => x
                .partial_cmp(&y)
                .ok_or_else(|| "NaN comparison in CEL".to_string()),
            _ => Err(format!("cannot order {a:?} and {b:?}")),
        },
    }
}

fn eval_math_call(name: &str, args: &[CelVal]) -> Result<CelVal, String> {
    match (name, args) {
        ("abs", [CelVal::Int(n)]) => Ok(CelVal::Int(n.wrapping_abs())),
        ("abs", [CelVal::Double(f)]) => Ok(CelVal::Double(f.abs())),
        ("greatest", [a, b]) => {
            let ord = cel_compare(a, b)?;
            Ok(if ord.is_ge() { a.clone() } else { b.clone() })
        }
        ("least", [a, b]) => {
            let ord = cel_compare(a, b)?;
            Ok(if ord.is_le() { a.clone() } else { b.clone() })
        }
        _ => Err(format!("unsupported math.{name}() call")),
    }
}

fn eval_member_call(
    recv: CelVal,
    name: &str,
    args: &[CelVal],
    case_ctx: Option<&AssertionEvalContext>,
) -> Result<CelVal, String> {
    match (recv, name, args) {
        (CelVal::Str(s), "contains", [CelVal::Str(sub)]) => Ok(CelVal::Bool(s.contains(sub))),
        (CelVal::Str(s), "startsWith", [CelVal::Str(p)]) => Ok(CelVal::Bool(s.starts_with(p))),
        (CelVal::Str(s), "endsWith", [CelVal::Str(suf)]) => Ok(CelVal::Bool(s.ends_with(suf))),
        (CelVal::Str(s), "matches", [CelVal::Str(pat)]) => {
            let re = Regex::new(pat).map_err(|e| format!("invalid regex `{pat}`: {e}"))?;
            Ok(CelVal::Bool(re.is_match(&s)))
        }
        (CelVal::Str(s), "lowerAscii", []) => Ok(CelVal::Str(s.to_ascii_lowercase())),
        (CelVal::Str(s), "upperAscii", []) => Ok(CelVal::Str(s.to_ascii_uppercase())),
        (CelVal::Str(s), "trim", []) => Ok(CelVal::Str(s.trim().to_string())),
        (CelVal::Str(s), "size", []) => Ok(CelVal::Int(s.chars().count() as i64)),
        (CelVal::List(l), "size", []) => Ok(CelVal::Int(l.len() as i64)),
        (CelVal::Map(m), "size", []) => Ok(CelVal::Int(m.len() as i64)),
        (CelVal::List(_), "count", [CelVal::Str(cat), CelVal::Str(glob)]) => {
            Ok(CelVal::Int(count_matching_calls(case_ctx, cat, glob)))
        }
        (other, _, _) => Err(format!(
            "unsupported member method `.{name}()` on {other:?}"
        )),
    }
}

fn eval_global_call(
    name: &str,
    args: &[CelVal],
    case_ctx: Option<&AssertionEvalContext>,
) -> Result<CelVal, String> {
    match (name, args) {
        ("callCount", [CelVal::Str(cat), CelVal::Str(glob)]) => {
            Ok(CelVal::Int(count_matching_calls(case_ctx, cat, glob)))
        }
        ("hasHeader", [CelVal::Str(h)]) => {
            let found = case_ctx
                .map(|ctx| ctx.headers.keys().any(|k| k.eq_ignore_ascii_case(h)))
                .unwrap_or(false);
            Ok(CelVal::Bool(found))
        }
        ("size", [CelVal::Str(s)]) => Ok(CelVal::Int(s.chars().count() as i64)),
        ("size", [CelVal::List(l)]) => Ok(CelVal::Int(l.len() as i64)),
        ("size", [CelVal::Map(m)]) => Ok(CelVal::Int(m.len() as i64)),
        ("int", [CelVal::Int(i)]) => Ok(CelVal::Int(*i)),
        ("int", [CelVal::Double(f)]) => Ok(CelVal::Int(*f as i64)),
        ("int", [CelVal::Str(s)]) => s
            .trim()
            .parse::<i64>()
            .map(CelVal::Int)
            .map_err(|_| format!("cannot parse `{s}` as int")),
        ("double", [CelVal::Double(f)]) => Ok(CelVal::Double(*f)),
        ("double", [CelVal::Int(i)]) => Ok(CelVal::Double(*i as f64)),
        ("double", [CelVal::Str(s)]) => s
            .trim()
            .parse::<f64>()
            .map(CelVal::Double)
            .map_err(|_| format!("cannot parse `{s}` as double")),
        ("string", [CelVal::Str(s)]) => Ok(CelVal::Str(s.clone())),
        ("string", [CelVal::Int(i)]) => Ok(CelVal::Str(i.to_string())),
        ("string", [CelVal::Double(f)]) => Ok(CelVal::Str(f.to_string())),
        ("string", [CelVal::Bool(b)]) => Ok(CelVal::Str(b.to_string())),
        ("bool", [CelVal::Bool(b)]) => Ok(CelVal::Bool(*b)),
        ("matches", [CelVal::Str(s), CelVal::Str(pat)]) => {
            let re = Regex::new(pat).map_err(|e| format!("invalid regex: {e}"))?;
            Ok(CelVal::Bool(re.is_match(s)))
        }
        ("isUUID", [CelVal::Str(s)]) => Ok(CelVal::Bool(Uuid::parse_str(s.trim()).is_ok())),
        ("isUUID", [_]) => Ok(CelVal::Bool(false)),
        ("isIP", [CelVal::Str(s)]) => Ok(CelVal::Bool(s.trim().parse::<IpAddr>().is_ok())),
        ("isIP", [_]) => Ok(CelVal::Bool(false)),
        ("isTimestamp", [v]) => Ok(CelVal::Bool(parse_timestamp_millis(v).is_some())),
        ("toTimestamp", [v]) => parse_timestamp_millis(v)
            .map(CelVal::Int)
            .ok_or_else(|| format!("cannot convert {v:?} to timestamp")),
        ("toNumber", [CelVal::Int(i)]) => Ok(CelVal::Double(*i as f64)),
        ("toNumber", [CelVal::Double(f)]) => Ok(CelVal::Double(*f)),
        ("toNumber", [CelVal::Str(s)]) => s
            .trim()
            .parse::<f64>()
            .map(CelVal::Double)
            .map_err(|_| format!("cannot convert `{s}` to number")),
        ("movedWithRun", [a, b]) => {
            let ok = match (parse_timestamp_millis(a), parse_timestamp_millis(b)) {
                (Some(ta), Some(tb)) => tb >= ta,
                _ => false,
            };
            Ok(CelVal::Bool(ok))
        }
        _ => Err(format!(
            "unsupported CEL call `{name}` with {} args",
            args.len()
        )),
    }
}

fn parse_timestamp_millis(val: &CelVal) -> Option<i64> {
    match val {
        CelVal::Int(n) => {
            if *n > 1_000_000_000_000 {
                Some(*n)
            } else if *n > 1_000_000_000 {
                Some(*n * 1000)
            } else {
                None
            }
        }
        CelVal::Str(s) => {
            let t = s.trim();
            if let Ok(dt) = DateTime::parse_from_rfc3339(t) {
                return Some(dt.timestamp_millis());
            }
            for fmt in [
                "%Y-%m-%d %H:%M:%S%.f",
                "%Y-%m-%d %H:%M:%S",
                "%Y/%m/%d %H:%M:%S",
            ] {
                if let Ok(ndt) = NaiveDateTime::parse_from_str(t, fmt) {
                    return Some(ndt.and_utc().timestamp_millis());
                }
            }
            if let Ok(n) = t.parse::<i64>() {
                return parse_timestamp_millis(&CelVal::Int(n));
            }
            None
        }
        _ => None,
    }
}

fn count_matching_calls(
    case_ctx: Option<&AssertionEvalContext>,
    category: &str,
    glob: &str,
) -> i64 {
    let Some(ctx) = case_ctx else {
        return 0;
    };
    let re = compile_glob(glob);
    ctx.calls
        .iter()
        .filter(|call| {
            let cat_ok = category == "*" || call.category == category;
            cat_ok && re.is_match(&call.operation_name)
        })
        .count() as i64
}

fn compile_glob(glob: &str) -> Regex {
    if glob.is_empty() || glob == "*" {
        return Regex::new("^.*$").expect("wildcard regex");
    }
    let mut pat = String::from("^");
    for ch in glob.chars() {
        match ch {
            '*' => pat.push_str(".*"),
            '?' => pat.push('.'),
            other => pat.push_str(&regex::escape(&other.to_string())),
        }
    }
    pat.push('$');
    Regex::new(&pat).unwrap_or_else(|_| Regex::new("^.*$").unwrap())
}

pub fn json_value_for_cel_test(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cel_validator_and_evaluator_cover_assertions_and_diff_filter_functions() {
        assert!(validate_case_assertion("response.status == 200 && body.fee == 0").is_ok());
        assert!(validate_case_assertion("status === 200").is_err());
        assert!(validate_case_assertion("undeclaredVar == 1").is_err());

        let mut headers = BTreeMap::new();
        headers.insert("X-Trace-Mode".to_string(), "replay".to_string());
        let ctx = AssertionEvalContext {
            status: 200,
            headers,
            body_raw: r#"{"flight":"SP9999","fee":0}"#.to_string(),
            baseline_status: Some(200),
            baseline_headers: BTreeMap::new(),
            baseline_body_raw: Some(r#"{"flight":"MU5101","fee":0}"#.to_string()),
            calls: vec![OutboundCallObservation {
                category: "HttpClient".to_string(),
                operation_name: "/ndc/airShopping".to_string(),
                request_body: "{}".to_string(),
                attributes: BTreeMap::new(),
            }],
        };

        let outcomes = evaluate_case_assertions(
            &[CelAssertionSpec {
                id: "c1".to_string(),
                expression: "status == 200 && hasHeader('x-trace-mode') && bodyRaw.contains('SP9999') && calls.count('HttpClient', '/ndc/*') == 1 && math.abs(body.fee - baseline.body.fee) == 0".to_string(),
                message: None,
            }],
            &ctx,
        );
        assert_eq!(outcomes.len(), 1);
        assert!(outcomes[0].passed, "outcome: {:?}", outcomes[0]);

        assert!(evaluate_diff_filter(
            "isUUID(base) && isUUID(test)",
            &json!("11111111-1111-4111-8111-111111111111"),
            &json!("22222222-2222-4222-8222-222222222222"),
            "$.requestId"
        )
        .unwrap());
        assert!(evaluate_diff_filter(
            "movedWithRun(base, test)",
            &json!("2026-01-01T00:00:00Z"),
            &json!("2026-11-29T00:00:00Z"),
            "$.timestamp"
        )
        .unwrap());
    }
}
