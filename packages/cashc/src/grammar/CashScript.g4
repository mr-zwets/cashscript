grammar CashScript;

sourceFile
    : pragmaDirective* importDirective* topLevelDefinition* EOF
    ;

pragmaDirective
    : 'pragma' pragmaName pragmaValue ';'
    ;

pragmaName
    : 'cashscript'
    ;

pragmaValue
    : versionConstraint versionConstraint?
    ;

versionConstraint
    : versionOperator? VersionLiteral
    ;

versionOperator
    : '^' | '~' | '>=' | '>' | '<' | '<=' | '='
    ;

importDirective
    : 'import' StringLiteral ';'
    ;

topLevelDefinition
    : globalFunctionDefinition
    | asmFunctionDefinition
    | constantDefinition
    | structDefinition
    | contractDefinition
    ;

structDefinition
    : 'struct' ident '{' structFieldDefinition* '}'
    ;

structFieldDefinition
    : typeName ident ';'
    ;

globalFunctionDefinition
    : 'function' ident parameterList ('returns' '(' typeName (',' typeName)* ')')? functionBody
    ;

asmFunctionDefinition
    : 'asm' 'function' ident parameterList asmReturnClause? '{' asmToken* '}'
    ;

asmReturnClause
    : '->' typeName
    | '->' '(' typeName (',' typeName)* ')'
    | 'returns' '(' typeName (',' typeName)* ')'
    ;

asmToken
    : Identifier
    | HexLiteral
    | NumberLiteral
    ;

constantDefinition
    : typeName 'constant' ident '=' expression ';'
    ;

contractDefinition
    : 'contract' ident parameterList '{' contractFunctionDefinition* '}'
    ;

contractFunctionDefinition
    : 'function' ident parameterList functionBody
    ;

functionBody
    : '{' statement* '}'
    ;

parameterList
    : '(' (parameter (',' parameter)* ','?)? ')'
    ;

parameter
    : typeName modifier* ident
    ;

block
    : '{' statement* '}'
    | statement
    ;

statement
    : controlStatement
    | nonControlStatement ';'
    ;

nonControlStatement
    : variableDefinition
    | tupleAssignment
    | structDestructuring
    | assignStatement
    | timeOpStatement
    | requireStatement
    | functionCallStatement
    | consoleStatement
    | returnStatement
    ;

functionCallStatement
    : functionCall
    ;

returnStatement
    : 'return' expression (',' expression)*
    ;

controlStatement
    : ifStatement
    | loopStatement
    ;

variableDefinition
    : typeName modifier* ident '=' expression
    ;

tupleAssignment
    : tupleTarget (',' tupleTarget)+ '=' expression
    | '(' tupleTarget (',' tupleTarget)+ ')' '=' expression
    ;

tupleTarget
    : typeName modifier* ident
    | ident
    ;

structDestructuring
    : ident '{' (structDestructuringTarget (',' structDestructuringTarget)* ','?)? '}' '=' expression
    ;

structDestructuringTarget
    : modifier* ident
    | ident ':' modifier* ident
    ;

assignStatement
    : ident op=('=' | '+=' | '-=') expression
    | ident op=('++' | '--')
    ;

timeOpStatement
    : 'require' '(' TxVar '>=' expression (',' requireMessage)? ')'
    ;

requireStatement
    : 'require' '(' expression (',' requireMessage)? ')'
    ;

consoleStatement
    : 'console.log' consoleParameterList
    ;

ifStatement
    : 'if' '(' expression ')' ifBlock=block ('else' elseBlock=block)?
    ;

loopStatement
    : doWhileStatement
    | whileStatement
    | forStatement
    ;

doWhileStatement
    : 'do' block 'while' '(' expression ')' ';'
    ;

whileStatement
    : 'while' '(' expression ')' block
    ;

forStatement
    : 'for' '(' forInit ';' expression ';' assignStatement ')' block
    ;

forInit
    : variableDefinition
    | assignStatement
    ;

requireMessage
    : StringLiteral
    ;

consoleParameter
    : ident
    | literal
    ;

consoleParameterList
    : '(' (consoleParameter (',' consoleParameter)* ','?)? ')'
    ;

functionCall
    : ident expressionList // Built-in global functions and user-defined global functions
    ;

expressionList
    : '(' (expression (',' expression)* ','?)? ')'
    ;

expression
    : '(' expression ')' # Parenthesised
    | typeCast '(' castable=expression ','? ')' # Cast
    | ident '(' '{' (structFieldInit (',' structFieldInit)* ','?)? '}' ')' # StructLiteral
    | ident '.' 'unsafe' expressionList # UnsafeStructCast
    | ident '.' 'check' expressionList # CheckedStructCast
    | functionCall # FunctionCallExpression
    | 'new' ident expressionList #Instantiation
    | expression '[' index=NumberLiteral ']' # TupleIndexOp
    | scope='tx.outputs' '[' expression ']' op=('.value' | '.lockingBytecode' | '.tokenCategory' | '.nftCommitment' | '.tokenAmount') # UnaryIntrospectionOp
    | scope='tx.inputs' '[' expression ']' op=('.value' | '.lockingBytecode' | '.outpointTransactionHash' | '.outpointIndex' | '.unlockingBytecode' | '.sequenceNumber' | '.tokenCategory' | '.nftCommitment' | '.tokenAmount') # UnaryIntrospectionOp
    | expression op=('.reverse()' | '.length') # UnaryOp
    | left=expression op='.split' '(' right=expression ')' # BinaryOp
    | element=expression '.slice' '(' start=expression ',' end=expression ')' # Slice
    | expression '.with' '(' '{' (structFieldInit (',' structFieldInit)* ','?)? '}' ')' # StructWith
    | expression ('.' ident | memberToken) # FieldAccess
    | op=('!' | '-' | '~') expression # UnaryOp
    | left=expression op=('*' | '/' | '%') right=expression # BinaryOp
    | left=expression op=('+' | '-') right=expression # BinaryOp
    | left=expression op=('>>' | '<<') right=expression # BinaryOp
    | left=expression op=('<' | '<=' | '>' | '>=') right=expression # BinaryOp
    | left=expression op=('==' | '!=') right=expression # BinaryOp
    | left=expression op='&' right=expression # BinaryOp
    | left=expression op='^' right=expression # BinaryOp
    | left=expression op='|' right=expression # BinaryOp
    | left=expression op='&&' right=expression # BinaryOp
    | left=expression op='||' right=expression # BinaryOp
    | '[' (expression (',' expression)* ','?)? ']' # Array
    | NullaryOp # NullaryOp
    | ident # Identifier
    | literal # LiteralExpression
    ;

structFieldInit
    : ident ':' expression
    ;

memberToken
    : '.value'
    | '.lockingBytecode'
    | '.outpointTransactionHash'
    | '.outpointIndex'
    | '.unlockingBytecode'
    | '.sequenceNumber'
    | '.tokenCategory'
    | '.nftCommitment'
    | '.tokenAmount'
    ;

modifier
    : 'constant'
    | 'unused'
    ;

literal
    : BooleanLiteral
    | numberLiteral
    | StringLiteral
    | DateLiteral
    | HexLiteral
    ;

numberLiteral
    : NumberLiteral NumberUnit?
    ;

typeName
    : PrimitiveType
    | BoundedBytes
    | UnboundedBytes
    | ident
    ;

ident
    : Identifier
    | 'asm'
    | 'unsafe'
    | 'check'
    ;

typeCast
    : PrimitiveType
    | UnboundedBytes
    | UnsafeCast
    ;

VersionLiteral
    : [0-9]+ '.' [0-9]+ '.' [0-9]+
    ;

BooleanLiteral
    : 'true' | 'false'
    ;

NumberUnit
    : 'satoshis' | 'sats' | 'finney' | 'bits' | 'bitcoin'
    | 'seconds' | 'minutes' | 'hours' | 'days' | 'weeks'
    ;

NumberLiteral
    : '-'? NumberPart ExponentPart?
    ;

NumberPart
    : [0-9]+ ('_' [0-9]+)*
    ;

ExponentPart
    : [eE] NumberPart
    ;

PrimitiveType
    : 'int'
    | 'bool'
    | 'string'
    | 'pubkey'
    | 'sig'
    | 'datasig'
    ;

UnboundedBytes
    : 'bytes'
    ;

BoundedBytes
    : 'bytes' Bound | 'byte'
    ;

Bound
    : [1-9] [0-9]*
    ;

StringLiteral
    : '"' ('\\"' | ~["\r\n])*? '"'
    | '\'' ('\\\'' | ~['\r\n])*? '\''
    ;

DateLiteral
    : 'date(' StringLiteral ')'
    ;

HexLiteral
    : '0' [xX] [0-9A-Fa-f]*
    ;

TxVar
    : 'this.age'
    | 'tx.time'
    ;

UnsafeCast
    : 'unsafe_int'
    | 'unsafe_bool'
    | 'unsafe_bytes' Bound?
    | 'unsafe_byte'
    ;

NullaryOp
    : 'this.activeInputIndex'
    | 'this.activeBytecode'
    | 'tx.inputs.length'
    | 'tx.outputs.length'
    | 'tx.version'
    | 'tx.locktime'
    ;

Identifier
    : [a-zA-Z] [a-zA-Z0-9_]*
    ;

WHITESPACE
    : [ \t\r\n\u000C]+ -> skip
    ;

COMMENT
    : '/*' .*? '*/' -> channel(HIDDEN)
    ;

LINE_COMMENT
    : '//' ~[\r\n]* -> channel(HIDDEN)
    ;
